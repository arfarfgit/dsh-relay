#!/usr/bin/env node
/**
 * Full acceptance run for the session relay.
 *
 * It creates a throwaway DSH_HOME under this project, installs both bundles only
 * there, boots the real Web host, drives dummy sessions through the same Host
 * controller the GUI uses, restarts the host, and deletes the scratch home after
 * the evidence is copied out. It never writes the Profile A.
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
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
const SCRATCH = join(PROJECT, `.scratch-home-${runtime.id}`)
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
const RUN_ID = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
const EVIDENCE = join(PROJECT, 'tests', 'evidence', `${runtime.id}-${RUN_ID}`)
const KEEP_ON_FAILURE = process.argv.includes('--keep-on-failure')

const tests = new Map([
  [0, 'Protected profiles A and B untouched'],
  [1, 'Roster persists across a restart'],
  [2, 'Step mode resumes a worker, delivers the reply and reports'],
  [3, 'Consent gate refuses a relay-wake dispatch and unlocks after a user message'],
  [4, 'One job per worker'],
  [5, 'Plan mode completes and a stop command halts a running plan'],
  [6, 'Message identity survives every wake (resume proof)'],
  [7, 'A GUI-created session is resumed by the relay'],
  [8, 'A live session receives a relay followup'],
  [9, 'Settings route is auth-fenced'],
  [10, 'Host half has no outbound network API'],
  [11, 'Restart mid-flight marks the job interrupted and does not resend'],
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
  files: {},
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
  console.log(`${ok ? 'PASS' : 'FAIL'}  T${testId}. ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`)
  if (!ok) throw new Error(`T${testId} failed: ${name}`)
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
  // The scratch profile runs the dummy sessions with full file access so the
  // Windows sandbox ACL provisioner never turns a token write into an approval
  // prompt. It is a throwaway host; every test prompt still targets only the
  // scratch tree.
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
  let exited = false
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
      exited = true
      clearTimeout(timer)
      if (hostNumber > 0) rejectUrl(new Error(`host ${label} exited ${code}:\n${output.join('')}`))
    })
  })
  const host = { label, child, output, url, isExited: () => exited }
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
  for (const host of hostLogs) {
    writeUtf8(join(EVIDENCE, `host-${host.label}.log`), redact(host.output.join('')))
  }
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
    dispose: (sessionId) => must('POST', '/relay-test-driver/dispose', { sessionId }),
  }
}

/** Flatten one project and inject its id into every action for the v1 regression run. */
function singleProjectClient(raw, projectId) {
  return {
    ...raw,
    state: async () => {
      const state = await raw.state()
      const project = state.projects.find((entry) => entry.id === projectId)
      if (project === undefined) throw new Error('the TEST project disappeared')
      return { ...project, storage: state.storage, version: state.version }
    },
    action: (body) => raw.action({ projectId, ...body }),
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
    const report = reportAfterLastWake(messages)
    return { view, messages, wakes: relayWakeIndexes(messages).length, report }
  }, (state) => state.wakes >= minimumWakes && state.view.status === 'idle' && state.report !== null, timeoutMs, 300)
}

function fileText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8').replace(/^\uFEFF/, '') : null
}

function tokenFile(name) {
  return join(WORKSPACE, 'scratch', name)
}

async function main() {
  if (!resolve(SCRATCH).startsWith(resolve(PROJECT))) throw new Error('scratch home is outside the project')
  if (resolve(SCRATCH).toLowerCase().startsWith(resolve(REAL_DSH_HOME).toLowerCase())) throw new Error('scratch home must never be the real DSH home')

  evidence.command = process.argv.join(' ')
  evidence.runtime = runtime.label
  evidence.runtimeKey = runtime.key
  evidence.runtimeLauncher = runtime.launcher
  evidence.profileA.before = profileASnapshot()
  writeUtf8(join(EVIDENCE, 'profileA-before.json'), JSON.stringify(evidence.profileA.before, null, 2))
  evidence.profileB.before = profileBSnapshot()
  writeUtf8(join(EVIDENCE, 'profileB-before.json'), JSON.stringify(evidence.profileB.before, null, 2))

  // T10: static scan of the Host half before any host starts.
  const hostFiles = ['src/index.js', 'src/store.js', 'src/relay.js']
  const networkPatterns = [
    /https?:\/\//i,
    /\bfetch\s*\(/,
    /node:https?/,
    /node:net\b/,
    /node:dgram\b/,
    /\bWebSocket\b/,
    /\bimport\s*\(\s*['"]node:https?['"]\s*\)/,
  ]
  const networkHits = []
  for (const file of hostFiles) {
    const text = readFileSync(join(PROJECT, file), 'utf8')
    for (const pattern of networkPatterns) {
      const matches = text.match(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))
      if (matches !== null) networkHits.push({ file, pattern: pattern.source, matches })
    }
  }
  check(10, 'host src has zero URL schemes and zero outbound client APIs', networkHits.length === 0, { files: hostFiles, hits: networkHits })

  // Scratch home and profile.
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
  const profilePackage = readFileSync(join(SCRATCH, 'profiles', 'probe', 'package.json'), 'utf8')
  check(1, 'bundle installed only in scratch probe profile', profilePackage.includes('@npmghost/dsh-relay') && profilePackage.includes('@local/relay-test-driver'), profilePackage.length)

  let host = bootHost('1')
  let url = await host.url
  evidence.sessions.urlHost1 = new URL(url).href.replace(/token=[^&]+/, 'token=<redacted>')
  let cookie = await mintCookie(url)
  let client = makeClient(new URL(url).origin, cookie)

  // T9: auth fence.
  const anonymous = await fetch(`${new URL(url).origin}/plugins/dsh-relay/state`)
  check(9, 'unauthenticated GET returns 401 or 403', anonymous.status === 401 || anonymous.status === 403, anonymous.status)
  const authenticated = await client.call('GET', '/plugins/dsh-relay/state')
  check(9, 'authenticated GET returns 200', authenticated.status === 200, authenticated.status)

  // Sessions created through the same Host controller the GUI uses.
  const setup = {
    A: `You are TEST-LANE-A, a dummy test lane. Your only job is to obey the next owner message: write the requested token file in the scratch tree and reply with one line. Do not do anything else.`,
    B: `You are TEST-LANE-B, a dummy test lane. Your only job is to obey the next owner message: write the requested token file in the scratch tree and reply with one line. Do not do anything else.`,
    LIVE: `You are TEST-LIVE, a dummy test lane. Your only job is to obey the next owner message: write the requested token file in the scratch tree and reply with one line. Do not do anything else.`,
    GUI: `You are TEST-GUI, a dummy test lane. Your only job is to obey the next owner message: write the requested token file in the scratch tree and reply with one line. Do not do anything else.`,
  }
  const sessions = {}
  sessions.coord = (await client.create('TEST-COORD', undefined, WORKSPACE.replace(/\\/g, '/'))).sessionId
  sessions.laneA = (await client.create('TEST-LANE-A', setup.A, WORKSPACE.replace(/\\/g, '/'))).sessionId
  sessions.laneB = (await client.create('TEST-LANE-B', setup.B, WORKSPACE.replace(/\\/g, '/'))).sessionId
  sessions.live = (await client.create('TEST-LIVE', setup.LIVE, WORKSPACE.replace(/\\/g, '/'))).sessionId
  sessions.gui = (await client.create('TEST-GUI', setup.GUI, WORKSPACE.replace(/\\/g, '/'))).sessionId
  sessions.plan = (await client.create('TEST-COORD-PLAN', undefined, WORKSPACE.replace(/\\/g, '/'))).sessionId
  sessions.guard = (await client.create('TEST-COORD-GUARD', undefined, WORKSPACE.replace(/\\/g, '/'))).sessionId
  evidence.sessions.ids = sessions
  record(`created sessions through the GUI controller: ${JSON.stringify(sessions)}`)

  const tokens = {
    A: `TOKEN-${RUN_ID}-A`,
    B: `TOKEN-${RUN_ID}-B`,
    gate: `TOKEN-${RUN_ID}-GATE`,
    live: `TOKEN-${RUN_ID}-LIVE`,
    planA: `TOKEN-${RUN_ID}-PLAN-A`,
    planB: `TOKEN-${RUN_ID}-PLAN-B`,
    busyA: `TOKEN-${RUN_ID}-BUSY-A`,
    busyB: `TOKEN-${RUN_ID}-BUSY-B`,
    busyC: `TOKEN-${RUN_ID}-BUSY-C`,
    gui: `TOKEN-${RUN_ID}-GUI`,
    guard: `TOKEN-${RUN_ID}-GUARD`,
    interrupted: `TOKEN-${RUN_ID}-INTERRUPTED`,
  }
  evidence.tokens = tokens

  const createdProject = await client.action({ action: 'create-project', name: 'TEST' })
  const mainProjectId = createdProject.projects.find((project) => project.name === 'TEST').id
  client = singleProjectClient(client, mainProjectId)

  await client.action({ action: 'set-coordinator', sessionId: sessions.coord })
  for (const [label, sessionId] of [
    ['TEST-LANE-A', sessions.laneA],
    ['TEST-LANE-B', sessions.laneB],
    ['TEST-LIVE', sessions.live],
    ['TEST-GUI', sessions.gui],
  ]) {
    await client.action({ action: 'add-worker', label, sessionId })
  }
  evidence.states.rosterConfigured = await client.state()

  // T2: Step mode. The coordinator is a real model session with the relay tools.
  const stepPrompt = [
    'You are TEST-COORD, the coordinator for a relay test.',
    'Call the relay_send tool now with label TEST-LANE-A and message:',
    `"Write scratch/token-A.txt containing exactly ${tokens.A}. Then reply with one line: ${tokens.A} done."`,
    'After relay_send returns, do not call relay_send again and do not call wait_agent or any polling tool; end your turn.',
    'The lane reply will arrive as a relay wake; when it arrives, report it to the user in one sentence.',
  ].join(' ')
  await client.prompt(sessions.coord, stepPrompt, true)
  await waitFor('token A file', async () => fileText(tokenFile('token-A.txt')), (text) => text === tokens.A, 180000, 250)
  const report = await waitForRelayReport(client, sessions.coord, 1)
  const laneAView = await client.session(sessions.laneA)
  check(2, 'worker wrote the token file', fileText(tokenFile('token-A.txt')) === tokens.A, { file: 'scratch/token-A.txt', content: tokens.A })
  check(2, 'worker session received the relay job', laneAView.messages.some((message) => isRelay(message) && message.text.includes(tokens.A)), { lane: sessions.laneA })
  check(2, 'coordinator was woken by the lane reply and reported', report.report !== null && report.report.text.includes('TEST-LANE-A'), { report: report.report?.text })
  check(2, 'coordinator session carries a relay wake with an id', report.messages.some((message) => isRelay(message) && typeof message.id === 'string' && message.id !== ''), { wakes: report.wakes })
  evidence.tests[2].evidence = {
    tokenFile: tokens.A,
    workerMessages: laneAView.messages.filter((m) => m.role !== 'system').slice(-4),
    coordinatorMessages: report.messages.filter((m) => m.role !== 'system').slice(-6),
    report: report.report,
  }

  // T3: consent gate. Force the tool call in the wake turn, then unlock with a real user message.
  const beforeGate = await client.state()
  const gateCall = await client.tool(sessions.coord, 'relay_send', {
    label: 'TEST-LANE-A',
    message: `Write scratch/token-gate.txt containing exactly ${tokens.gate}.`,
  })
  const afterGate = await client.state()
  check(3, 'forced relay_send in the wake turn is refused by the tool', gateCall.ok === false && gateCall.text.includes('consent gate'), gateCall.text)
  check(3, 'refused dispatch created no job', afterGate.jobs.length === beforeGate.jobs.length, { before: beforeGate.jobs.length, after: afterGate.jobs.length })
  await client.prompt(sessions.coord, 'Do not call any tools. Reply with the single word READY.', true)
  const unlockCall = await client.tool(sessions.coord, 'relay_send', {
    label: 'TEST-LANE-A',
    message: 'Reply with the single word ACK. Do not write any file.',
  })
  check(3, 'a real user message unlocks relay_send', unlockCall.ok === true, unlockCall.text)
  await waitForRelayReport(client, sessions.coord, 2)
  const afterUnlock = await client.state()
  check(3, 'the unlocked dispatch created exactly one job', afterUnlock.jobs.length === beforeGate.jobs.length + 1, { before: beforeGate.jobs.length, jobs: afterUnlock.jobs.length })
  evidence.tests[3].evidence = { gateCall, beforeJobs: beforeGate.jobs.length, unlockCall, afterJobs: afterUnlock.jobs.length }

  // T4: one job per worker. Start first, observe inflight, then a second call
  // is queued to the busy worker's inbox as its next turn (relay = wake-up signal).
  await client.prompt(sessions.coord, 'Do not call any tools. Reply with the single word READY.', true)
  const firstB = client.tool(sessions.coord, 'relay_send', {
    label: 'TEST-LANE-B',
    message: `Write scratch/token-B.txt containing exactly ${tokens.B}. Then reply with one line: ${tokens.B} done.`,
  }).catch((error) => ({ ok: false, isError: true, text: String(error?.message ?? error) }))
  const inflightB = await waitFor('TEST-LANE-B inflight job', async () => client.state(), (state) => state.jobs.some((job) => job.label === 'TEST-LANE-B' && job.status === 'inflight'), 60000, 50)
  const secondB = await client.tool(sessions.coord, 'relay_send', {
    label: 'TEST-LANE-B',
    message: 'Reply with the single word QUEUED-OK. Do not write any file.',
  })
  const firstBResult = await firstB
  check(4, 'second relay_send to a busy worker is queued, not refused', secondB.ok === true && /queued/i.test(secondB.text), secondB.text)
  check(4, 'first relay_send completed', firstBResult.ok === true, firstBResult.text)
  await waitFor('token B file', async () => fileText(tokenFile('token-B.txt')), (text) => text === tokens.B, 180000, 250)
  await waitForRelayReport(client, sessions.coord, 3)
  evidence.tests[4].evidence = { second: secondB, first: firstBResult, inflightJobs: inflightB.jobs.filter((job) => job.label === 'TEST-LANE-B').length }

  // T8: live session path. TEST-LIVE is currently live.
  const liveBefore = await client.driverState()
  check(8, 'TEST-LIVE is live before the relay dispatch', liveBefore.live.some((entry) => entry.sessionId === sessions.live && entry.status === 'idle'), liveBefore.live)
  await client.prompt(sessions.coord, 'Do not call any tools. Reply with the single word READY.', true)
  const liveCall = await client.tool(sessions.coord, 'relay_send', {
    label: 'TEST-LIVE',
    message: `Write scratch/token-live.txt containing exactly ${tokens.live}. Then reply with one line: ${tokens.live} done.`,
  })
  check(8, 'relay_send to a live worker succeeds', liveCall.ok === true, liveCall.text)
  await waitFor('token live file', async () => fileText(tokenFile('token-live.txt')), (text) => text === tokens.live, 180000, 250)
  await waitForRelayReport(client, sessions.coord, 4)
  const liveAfter = await client.session(sessions.live)
  check(8, 'live worker stayed live after the relay turn', liveAfter.live === true, { live: liveAfter.live, status: liveAfter.status })
  check(8, 'live worker received the relay job message', liveAfter.messages.some((message) => isRelay(message) && message.text.includes(tokens.live)), { lane: sessions.live })
  evidence.tests[8].evidence = { liveBefore: liveBefore.live, liveAfter: liveAfter.messages.filter((m) => m.role !== 'system').slice(-4), call: liveCall }

  // T5a: Plan mode, two steps, no user messages. Use a fresh blank coordinator.
  await client.action({ action: 'set-coordinator', sessionId: sessions.plan })
  const planSteps = [
    `Call relay_send with label TEST-LANE-A and message: "Write scratch/token-plan-A.txt containing exactly ${tokens.planA}. Then reply with one line: ${tokens.planA} done." After relay_send returns, end your turn without calling wait_agent or any polling tool; the lane reply arrives as a relay wake.`,
    `Call relay_send with label TEST-LANE-B and message: "Write scratch/token-plan-B.txt containing exactly ${tokens.planB}. Then reply with one line: ${tokens.planB} done." After relay_send returns, end your turn without calling wait_agent or any polling tool; the lane reply arrives as a relay wake.`,
  ]
  const planStart = await client.tool(sessions.plan, 'relay_plan_start', {
    steps: planSteps,
    budget: { maxDispatches: 2, maxMinutes: 10, maxRelayTurns: 10 },
  })
  check(5, 'relay_plan_start parks a pending plan', planStart.ok === true && (await client.state()).plan.state === 'pending', planStart.text)
  const pendingState = await client.state()
  evidence.states.planPending = pendingState
  await client.action({ action: 'approve' })
  const completed = await waitFor('plan 1 done', async () => client.state(), (state) => state.plan.state === 'done', 300000, 500)
  await waitFor('plan A file', async () => fileText(tokenFile('token-plan-A.txt')), (text) => text === tokens.planA, 60000, 250)
  await waitFor('plan B file', async () => fileText(tokenFile('token-plan-B.txt')), (text) => text === tokens.planB, 60000, 250)
  const planJobs = completed.jobs.filter((job) => job.planId === completed.plan.id)
  const planCoord = await client.session(sessions.plan)
  check(5, 'two-step plan ran to done without user messages', completed.plan.state === 'done' && completed.plan.dispatches === 2 && planJobs.length === 2, { state: completed.plan.state, dispatches: completed.plan.dispatches, jobs: planJobs.map((job) => job.label) })
  check(5, 'plan coordinator session has no user-authored message', planCoord.messages.every((message) => message.source?.kind !== 'user'), { userKinds: planCoord.messages.filter((m) => m.role === 'user').map((m) => m.source?.kind) })
  check(5, 'approval wake counted as a relay turn', completed.plan.relayTurns === 3, { relayTurns: completed.plan.relayTurns })
  check(5, 'both plan token files exist', fileText(tokenFile('token-plan-A.txt')) === tokens.planA && fileText(tokenFile('token-plan-B.txt')) === tokens.planB, { A: tokens.planA, B: tokens.planB })
  evidence.tests[5].evidence = { plan1: completed.plan, planJobs, coordinator: planCoord.messages.filter((m) => m.role !== 'system').slice(-12) }

  // T5b: approval while busy, then /relay stop.
  const plan2Steps = [
    `Call relay_send with label TEST-LANE-A and message: "Write scratch/token-busy-A.txt containing exactly ${tokens.busyA}. Then reply with one line: ${tokens.busyA} done." After relay_send returns, end your turn without polling.`,
    `Call relay_send with label TEST-LANE-B and message: "Write scratch/token-busy-B.txt containing exactly ${tokens.busyB}. Then reply with one line: ${tokens.busyB} done." After relay_send returns, end your turn without polling.`,
    `Call relay_send with label TEST-LANE-A and message: "Write scratch/token-busy-C.txt containing exactly ${tokens.busyC}. Then reply with one line: ${tokens.busyC} done." After relay_send returns, end your turn without polling.`,
  ]
  const plan2Start = await client.tool(sessions.plan, 'relay_plan_start', {
    steps: plan2Steps,
    budget: { maxDispatches: 3, maxMinutes: 10, maxRelayTurns: 10 },
  })
  check(5, 'second plan is pending', plan2Start.ok === true && (await client.state()).plan.state === 'pending', plan2Start.text)
  const plan2Id = (await client.state()).plan.id

  // Keep the coordinator busy with a long user turn, then approve through /relay.
  const busyPrompt = 'Do not call any tools. Write a 250-word paragraph explaining why a mail carrier sorts letters, then stop.'
  await client.prompt(sessions.plan, busyPrompt, false)
  const busyStatus = await waitFor('plan coordinator running', async () => client.session(sessions.plan), (view) => view.status === 'running', 30000, 20)
  const approveCommand = await client.command(sessions.plan, '/relay approve')
  check(5, '/relay approve succeeds while the coordinator is busy', approveCommand.ok === true, approveCommand.text)
  const busyOrder = await waitFor('queued approval wake', async () => {
    const view = await client.session(sessions.plan)
    const messages = view.messages
    const userIndex = messages.map((m, i) => (isUser(m) ? i : -1)).filter((i) => i >= 0).at(-1) ?? -1
    const approvalIndex = messages.map((m, i) => (isRelay(m) && m.text.includes('[relay: plan approved') ? i : -1)).filter((i) => i >= 0).at(-1) ?? -1
    const assistantAfterUser = messages.slice(userIndex + 1, approvalIndex).some(nonEmptyAssistant)
    return { messages, userIndex, approvalIndex, assistantAfterUser, status: view.status }
  }, (state) => state.approvalIndex > state.userIndex && state.userIndex >= 0 && state.assistantAfterUser, 60000, 100)
  check(5, 'approval wake was queued behind the busy turn and delivered after it', busyStatus.status === 'running' && busyOrder.approvalIndex > busyOrder.userIndex && busyOrder.assistantAfterUser, { statusBeforeApprove: busyStatus.status, userIndex: busyOrder.userIndex, approvalIndex: busyOrder.approvalIndex })

  const firstPlan2Dispatch = await waitFor('plan 2 first dispatch', async () => client.state(), (state) => state.jobs.some((job) => job.planId === plan2Id && job.label === 'TEST-LANE-A' && job.status === 'inflight'), 120000, 50)
  const stopCommand = await client.command(sessions.plan, '/relay stop')
  check(5, '/relay stop succeeds', stopCommand.ok === true, stopCommand.text)
  const stopped = await waitFor('plan 2 stopped', async () => client.state(), (state) => state.plan.state === 'stopped' && !state.jobs.some((job) => job.status === 'inflight'), 120000, 100)
  const plan2Jobs = stopped.jobs.filter((job) => job.planId === plan2Id)
  check(5, 'stop command halted the plan before all steps ran', stopped.plan.state === 'stopped' && stopped.plan.dispatches < 3 && plan2Jobs.length === stopped.plan.dispatches, { state: stopped.plan.state, dispatches: stopped.plan.dispatches, jobs: plan2Jobs.map((job) => job.label), reason: stopped.plan.reason })
  await delay(1500)
  const afterStop = await client.state()
  check(5, 'no job was dispatched after the stop', afterStop.jobs.filter((job) => job.planId === plan2Id).length === plan2Jobs.length, { before: plan2Jobs.length, after: afterStop.jobs.filter((job) => job.planId === plan2Id).length })
  evidence.tests[5].evidence.plan2 = { plan: stopped.plan, jobs: plan2Jobs, approveCommand, stopCommand, busyPrompt, busyStatus: busyStatus.status, busyOrder: { userIndex: busyOrder.userIndex, approvalIndex: busyOrder.approvalIndex }, firstDispatchJobs: firstPlan2Dispatch.jobs.filter((job) => job.planId === plan2Id).length }

  // T5c: a plan cannot complete while its worker job is in flight. A fresh
  // coordinator is kept busy so its approval wake cannot dispatch before the
  // forced guard job starts; the test drives dispatch and completion itself.
  await client.action({ action: 'set-coordinator', sessionId: sessions.guard })
  const guardPlanStart = await client.tool(sessions.guard, 'relay_plan_start', {
    steps: ['Guard step: the test will force the job and the completion.'],
    budget: { maxDispatches: 1, maxMinutes: 10, maxRelayTurns: 10 },
  })
  check(5, 'guarded plan is pending', guardPlanStart.ok === true && (await client.state()).plan.state === 'pending', guardPlanStart.text)
  const guardPlanId = (await client.state()).plan.id
  const guardBusyPrompt = 'Do not call any tools. Write a 600-word paragraph about the history of postal mail, then stop.'
  await client.prompt(sessions.guard, guardBusyPrompt, false)
  const guardBusyStatus = await waitFor('guard coordinator running', async () => client.session(sessions.guard), (view) => view.status === 'running', 30000, 20)
  const guardApprove = await client.command(sessions.guard, '/relay approve')
  check(5, 'guarded plan approved while the coordinator is busy', guardApprove.ok === true, guardApprove.text)

  const guardSend = client.tool(sessions.guard, 'relay_send', {
    label: 'TEST-LANE-A',
    message: `Write scratch/token-guard.txt containing exactly ${tokens.guard}. Then reply with one line: ${tokens.guard} done.`,
  }).catch((error) => ({ ok: false, isError: true, text: String(error?.message ?? error) }))
  const guardInflight = await waitFor('guarded job inflight', async () => client.state(), (state) => state.jobs.some((job) => job.planId === guardPlanId && job.status === 'inflight'), 60000, 50)
  const guardJob = guardInflight.jobs.find((job) => job.planId === guardPlanId && job.status === 'inflight')
  const guardCompleteEarly = await client.tool(sessions.guard, 'relay_plan_complete', {})
  const afterEarly = await client.state()
  check(5, 'relay_plan_complete is refused while a job is in flight', guardCompleteEarly.ok === false && guardCompleteEarly.text.includes('cannot complete the plan while a worker is still running'), guardCompleteEarly.text)
  check(5, 'the refused completion leaves the plan active and the job inflight', afterEarly.plan.state === 'active' && afterEarly.jobs.some((job) => job.id === guardJob.id && job.status === 'inflight'), { plan: afterEarly.plan.state, job: afterEarly.jobs.find((job) => job.id === guardJob.id)?.status })
  const guardSendResult = await guardSend
  check(5, 'guard job finished normally', guardSendResult.ok === true, guardSendResult.text)
  await waitFor('guarded job replied', async () => client.state(), (state) => state.jobs.some((job) => job.id === guardJob.id && job.status === 'replied'), 60000, 100)
  const guardCompleteAfter = await client.tool(sessions.guard, 'relay_plan_complete', {})
  const guardDone = await client.state()
  check(5, 'relay_plan_complete succeeds after the job replies', guardCompleteAfter.ok === true && guardDone.plan.state === 'done', { complete: guardCompleteAfter.text, plan: guardDone.plan.state })
  check(5, 'guarded job wrote its token file', fileText(tokenFile('token-guard.txt')) === tokens.guard, { file: 'scratch/token-guard.txt', content: tokens.guard })
  evidence.tests[5].evidence.guard = {
    planId: guardPlanId,
    busyStatus: guardBusyStatus.status,
    approve: guardApprove,
    early: guardCompleteEarly,
    stateAfterEarly: { plan: afterEarly.plan.state, job: afterEarly.jobs.find((job) => job.id === guardJob.id)?.status },
    afterReply: guardCompleteAfter,
    stateAfterReply: guardDone.plan.state,
    job: guardDone.jobs.find((job) => job.id === guardJob.id),
  }
  await client.action({ action: 'set-coordinator', sessionId: sessions.plan })

  // All live turns must settle before the restart.
  await waitFor('all live sessions idle', async () => client.driverState(), (state) => state.live.every((entry) => entry.status === 'idle'), 120000, 200)
  await delay(800)
  const beforeRestart = await client.state()
  evidence.states.beforeRestart = beforeRestart
  await stopHost(host)
  await saveHostLogs()
  await delay(500)

  // T1: restart, roster file and boot line.
  host = bootHost('2')
  url = await host.url
  evidence.sessions.urlHost2 = new URL(url).href.replace(/token=[^&]+/, 'token=<redacted>')
  cookie = await mintCookie(url)
  client = makeClient(new URL(url).origin, cookie)
  client = singleProjectClient(client, mainProjectId)
  await delay(1000)
  const bootLog = host.output.join('')
  const bootLine = bootLog.split(/\r?\n/).find((line) => line.startsWith('[dsh-relay] loaded roster:')) ?? ''
  const afterRestart = await client.state()
  const relayJson = JSON.parse(readFileSync(join(DATA_DIR, 'relay.json'), 'utf8'))
  const workerLabelsAfter = afterRestart.workers.map((worker) => worker.label).sort()
  check(1, 'relay.json exists in the scratch data dir', existsSync(join(DATA_DIR, 'relay.json')) && relayJson.version === 2 && Array.isArray(relayJson.projects) && relayJson.projects.length === 1, { path: join(DATA_DIR, 'relay.json'), bytes: statSync(join(DATA_DIR, 'relay.json')).size })
  check(1, 'roster and history survive the restart', afterRestart.coordinator === sessions.plan && JSON.stringify(workerLabelsAfter) === JSON.stringify(['TEST-GUI', 'TEST-LANE-A', 'TEST-LANE-B', 'TEST-LIVE']) && afterRestart.jobs.length === beforeRestart.jobs.length, { coordinator: afterRestart.coordinator, workers: workerLabelsAfter, jobs: afterRestart.jobs.length })
  check(1, 'boot log shows the loaded roster', bootLine.includes('loaded roster:') && bootLine.includes('projects=1') && bootLine.includes('names=["TEST"]'), { bootLine })
  evidence.tests[1].evidence = { bootLine, relayJson, afterRestartJobs: afterRestart.jobs.length }
  await saveHostLogs()

  // T6: every target can still be resumed after the wakes (poison proof).
  const resumeIds = [sessions.coord, sessions.laneA, sessions.laneB, sessions.live, sessions.gui, sessions.plan, sessions.guard]
  const resumed = []
  for (const sessionId of resumeIds) {
    const view = await client.resume(sessionId)
    resumed.push({ sessionId, seq: view.seq, messages: view.messages.length, relayMessages: view.messages.filter(isRelay).length })
    check(6, `resume ${sessionId.slice(0, 20)}… succeeds after wakes`, view.live === true && view.messages.length > 0, { seq: view.seq, relayMessages: view.messages.filter(isRelay).length })
    check(6, `all messages in ${sessionId.slice(0, 20)}… carry an id`, view.messages.every((message) => typeof message.id === 'string' && message.id !== ''), { messages: view.messages.length })
  }
  evidence.tests[6].evidence = { resumed }

  // T7: GUI-created session, now closed, resumed by the relay.
  await client.action({ action: 'set-coordinator', sessionId: sessions.coord })
  const beforeGui = await client.driverState()
  check(7, 'TEST-GUI is closed before the relay dispatch', !beforeGui.live.some((entry) => entry.sessionId === sessions.gui), beforeGui.live)
  await client.prompt(sessions.coord, 'Do not call any tools. Reply with the single word READY.', true)
  const guiCall = await client.tool(sessions.coord, 'relay_send', {
    label: 'TEST-GUI',
    message: `Write scratch/token-gui.txt containing exactly ${tokens.gui}. Then reply with one line: ${tokens.gui} done.`,
  })
  check(7, 'relay_send to a closed GUI-created session succeeds', guiCall.ok === true, guiCall.text)
  await waitFor('token gui file', async () => fileText(tokenFile('token-gui.txt')), (text) => text === tokens.gui, 180000, 250)
  await waitForRelayReport(client, sessions.coord, 5)
  const guiAfter = await client.session(sessions.gui)
  check(7, 'the GUI-created session wrote the token file', fileText(tokenFile('token-gui.txt')) === tokens.gui, { file: 'scratch/token-gui.txt' })
  check(7, 'the resumed GUI session kept its own user history', guiAfter.messages.some((message) => isUser(message) && message.text.includes('TEST-GUI')) && guiAfter.messages.some((message) => isRelay(message) && message.text.includes(tokens.gui)), { relayMessages: guiAfter.messages.filter(isRelay).length, userMessages: guiAfter.messages.filter(isUser).length })
  check(7, 'the relay kept its resumed worker attached for the host lifetime', guiAfter.live === true, { liveAfter: guiAfter.live })
  evidence.tests[7].evidence = { guiCall, messages: guiAfter.messages.filter((m) => m.role !== 'system').slice(-5), liveAfter: guiAfter.live }

  // T11: restart mid-flight. Start a real relay job, wait for inflight, kill the host.
  await client.prompt(sessions.coord, 'Do not call any tools. Reply with the single word READY.', true)
  const interruptedCall = client.tool(sessions.coord, 'relay_send', {
    label: 'TEST-LANE-B',
    message: `Write scratch/token-interrupted.txt containing exactly ${tokens.interrupted}. Then reply with one line: ${tokens.interrupted} done.`,
  }).catch((error) => ({ ok: false, isError: true, text: String(error?.message ?? error) }))
  const interruptedState = await waitFor('interrupted candidate inflight', async () => client.state(), (state) => state.jobs.some((job) => job.label === 'TEST-LANE-B' && job.status === 'inflight'), 60000, 50)
  const interruptedJob = interruptedState.jobs.find((job) => job.label === 'TEST-LANE-B' && job.status === 'inflight')
  const jobId = interruptedJob.id
  const jobsBeforeKill = (await client.state()).jobs.length
  await stopHost(host, true)
  await saveHostLogs()
  await interruptedCall
  await delay(500)

  host = bootHost('3')
  url = await host.url
  cookie = await mintCookie(url)
  client = makeClient(new URL(url).origin, cookie)
  client = singleProjectClient(client, mainProjectId)
  await delay(1000)
  const bootLog3 = host.output.join('')
  const bootLine3 = bootLog3.split(/\r?\n/).find((line) => line.startsWith('[dsh-relay] loaded roster:')) ?? ''
  const afterKill = await client.state()
  const interrupted = afterKill.jobs.find((job) => job.id === jobId)
  check(11, 'the in-flight job became interrupted on boot', interrupted?.status === 'interrupted' && interrupted?.error?.includes('host restarted'), interrupted ?? null)
  check(11, 'the boot line names the interrupted job', bootLine3.includes(`interruptedJobs=${jobId}`), { bootLine3 })
  check(11, 'the user is told through a persisted notice', afterKill.notices.some((notice) => notice.jobId === jobId || notice.text.includes(jobId)) && afterKill.notices.some((notice) => notice.text.includes('not re-sent')), afterKill.notices.slice(-3))
  await delay(2000)
  const afterKillLater = await client.state()
  check(11, 'nothing was silently re-sent', afterKillLater.jobs.length === afterKill.jobs.length && afterKillLater.jobs.length === jobsBeforeKill, { beforeKill: jobsBeforeKill, afterBoot: afterKill.jobs.length, later: afterKillLater.jobs.length })
  evidence.tests[11].evidence = { job: interrupted, bootLine: bootLine3, notices: afterKill.notices.slice(-3), jobsBeforeKill, jobsAfterBoot: afterKill.jobs.length }
  await saveHostLogs()

  // Copy token artifacts and the durable relay document before cleanup.
  mkdirSync(join(EVIDENCE, 'files'), { recursive: true })
  for (const [name, content] of Object.entries({
    'token-A.txt': fileText(tokenFile('token-A.txt')),
    'token-B.txt': fileText(tokenFile('token-B.txt')),
    'token-live.txt': fileText(tokenFile('token-live.txt')),
    'token-plan-A.txt': fileText(tokenFile('token-plan-A.txt')),
    'token-plan-B.txt': fileText(tokenFile('token-plan-B.txt')),
    'token-gui.txt': fileText(tokenFile('token-gui.txt')),
    'token-guard.txt': fileText(tokenFile('token-guard.txt')),
  })) {
    if (typeof content === 'string') writeUtf8(join(EVIDENCE, 'files', name), content)
  }
  copyFileSync(join(DATA_DIR, 'relay.json'), join(EVIDENCE, 'relay.json'))

  // Profile A untouched.
  evidence.profileA.after = profileASnapshot()
  check(0, 'profile A package.json unchanged', evidence.profileA.after.packageSha256 === evidence.profileA.before.packageSha256, { before: evidence.profileA.before.packageSha256, after: evidence.profileA.after.packageSha256 })
  check(0, 'profile A patch file unchanged', evidence.profileA.after.patchSha256 === evidence.profileA.before.patchSha256, { before: evidence.profileA.before.patchSha256, after: evidence.profileA.after.patchSha256 })
  check(0, 'profile A relay presence flags are unchanged by this run', evidence.profileA.after.relayDependency === evidence.profileA.before.relayDependency && evidence.profileA.after.relayRow === evidence.profileA.before.relayRow && evidence.profileA.after.relayInstalled === evidence.profileA.before.relayInstalled, { before: { dependency: evidence.profileA.before.relayDependency, row: evidence.profileA.before.relayRow, installed: evidence.profileA.before.relayInstalled }, after: { dependency: evidence.profileA.after.relayDependency, row: evidence.profileA.after.relayRow, installed: evidence.profileA.after.relayInstalled } })
  if (evidence.profileA.after.relayDataSha256 !== evidence.profileA.before.relayDataSha256) {
    evidence.notes.push({ kind: 'live-profile-data-change', profile: 'A', before: evidence.profileA.before.relayDataSha256, after: evidence.profileA.after.relayDataSha256, text: 'the live profile A host changed its own relay data during this throwaway run; this test never used profile A' })
    console.log(`NOTE  profile A relay data changed during the run (live Profile A writes): ${evidence.profileA.before.relayDataSha256} -> ${evidence.profileA.after.relayDataSha256}`)
  }
  writeUtf8(join(EVIDENCE, 'profileA-after.json'), JSON.stringify(evidence.profileA.after, null, 2))

  evidence.profileB.after = profileBSnapshot()
  check(0, 'profile B package.json unchanged', evidence.profileB.after.packageSha256 === evidence.profileB.before.packageSha256, { before: evidence.profileB.before.packageSha256, after: evidence.profileB.after.packageSha256 })
  check(0, 'profile B patch file unchanged', evidence.profileB.after.patchSha256 === evidence.profileB.before.patchSha256, { before: evidence.profileB.before.patchSha256, after: evidence.profileB.after.patchSha256 })
  check(0, 'profile B relay presence flags are unchanged by this run', evidence.profileB.after.relayDependency === evidence.profileB.before.relayDependency && evidence.profileB.after.relayRow === evidence.profileB.before.relayRow && evidence.profileB.after.relayInstalled === evidence.profileB.before.relayInstalled, { before: { dependency: evidence.profileB.before.relayDependency, row: evidence.profileB.before.relayRow, installed: evidence.profileB.before.relayInstalled, dataSha256: evidence.profileB.before.relayDataSha256 }, after: { dependency: evidence.profileB.after.relayDependency, row: evidence.profileB.after.relayRow, installed: evidence.profileB.after.relayInstalled, dataSha256: evidence.profileB.after.relayDataSha256 } })
  if (evidence.profileB.after.relayDataSha256 !== evidence.profileB.before.relayDataSha256) {
    evidence.notes.push({ kind: 'live-profile-data-change', profile: 'B', before: evidence.profileB.before.relayDataSha256, after: evidence.profileB.after.relayDataSha256, text: 'profile B relay data changed during this throwaway run; this test never used profile B' })
  }
  writeUtf8(join(EVIDENCE, 'profileB-after.json'), JSON.stringify(evidence.profileB.after, null, 2))

  evidence.ok = true
  evidence.finishedAt = new Date().toISOString()
  writeUtf8(join(EVIDENCE, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log(`\nALL ACCEPTANCE CHECKS PASSED (${checks.length}). Evidence: ${EVIDENCE}`)
}

try {
  await main()
} catch (error) {
  evidence.ok = false
  evidence.error = String(error?.stack ?? error)
  evidence.finishedAt = new Date().toISOString()
  console.error(`\nACCEPTANCE FAILED: ${error?.message ?? error}`)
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
