import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createRelayStore } from '../src/store.js'
import { createRelay } from '../src/relay.js'

function message(role, text, source) {
  return {
    id: randomUUID(),
    role,
    content: [{ type: 'text', text }],
    ...(source === undefined ? {} : { source }),
  }
}

test('each project has its own wall-time deadline timer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-timer-'))
  try {
    const store = createRelayStore({ dataDir: dir })
    store.boot()
    const p1 = store.createProject('P1')
    const p2 = store.createProject('P2')
    store.setCoordinator(p1.id, 'session-c1')
    store.setCoordinator(p2.id, 'session-c2')
    store.startPlan(p1.id, ['p1'], { maxMinutes: 0.01, maxDispatches: 1, maxRelayTurns: 10 })
    store.startPlan(p2.id, ['p2'], { maxMinutes: 10, maxDispatches: 1, maxRelayTurns: 10 })
    const wakes = { 'session-c1': [], 'session-c2': [] }
    const ctx = {
      agents: {
        get: (id) => ({ session: { id }, status: 'idle', followup: (message) => { wakes[id]?.push(message) } }),
      },
      logger: { error: () => {} },
    }
    const relay = createRelay(ctx, store, { logger: ctx.logger })
    await relay.approvePlanFromUser(p1.id)
    await relay.approvePlanFromUser(p2.id)
    assert.equal(store.snapshot().projects.find((project) => project.id === p1.id).plan.state, 'active')
    assert.equal(store.snapshot().projects.find((project) => project.id === p2.id).plan.state, 'active')
    await delay(1300)
    const after = store.snapshot()
    const one = after.projects.find((project) => project.id === p1.id)
    const two = after.projects.find((project) => project.id === p2.id)
    assert.equal(one.plan.state, 'stopped')
    assert.equal(one.plan.reason, 'budget: max wall time')
    assert.equal(two.plan.state, 'active')
    assert.ok(wakes['session-c1'].length >= 2, 'the stopped project coordinator receives the stop notice')
    assert.equal(wakes['session-c2'].length, 1, 'the other project only received its approval wake')
    relay.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a resumed worker is retained, its session is not disposed at the wake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-wake-'))
  try {
    const store = createRelayStore({ dataDir: dir })
    store.boot()
    const project = store.createProject('P1')
    store.setCoordinator(project.id, 'session-coord')
    store.addWorker(project.id, 'SITE', 'session-site')

    const coordinatorSession = {
      id: 'session-coord',
      messages: [message('user', 'Please send a job.', { kind: 'user' })],
      deriveMessages() { return this.messages },
    }
    const coordinator = {
      session: coordinatorSession,
      status: 'idle',
      wakes: [],
      followup(wake) { this.wakes.push(wake) },
    }

    let workerDisposeCalls = 0
    const workerSession = {
      id: 'session-site',
      messages: [],
      deriveMessages() { return this.messages },
    }
    const worker = {
      session: workerSession,
      status: 'idle',
      turn: null,
      followup(job) {
        this.session.messages.push(job)
        this.status = 'running'
        this.turn = new Promise((resolve) => {
          setTimeout(() => {
            this.session.messages.push(message('assistant', 'TOKEN-WAKE-OK'))
            this.status = 'idle'
            resolve()
          }, 20)
        })
      },
      whenIdle() { return this.turn ?? Promise.resolve() },
      cancel() {},
    }
    const handle = {
      agent: worker,
      dispose: async () => {
        workerDisposeCalls += 1
      },
    }

    const ctx = {
      agents: {
        get: (id) => (id === 'session-coord' ? coordinator : undefined),
        resume: async () => handle,
      },
      logger: { error: () => {} },
    }
    const relay = createRelay(ctx, store, { logger: ctx.logger })

    const started = Date.now()
    const result = await relay.dispatch(coordinator, 'SITE', 'Write a token and reply.')
    const elapsed = Date.now() - started
    assert.match(result, /lane reply was delivered/)
    assert.equal(coordinator.wakes.length, 1)
    assert.match(coordinator.wakes[0].content[0].text, /\[relay: lane reply from SITE @ P1\]/)
    assert.match(coordinator.wakes[0].content[0].text, /Project: P1/)
    assert.equal(coordinator.wakes[0].source.kind, 'dsh-relay')
    assert.ok(elapsed < 400, `wake path took ${elapsed} ms`)
    const afterWake = store.snapshot().projects[0].jobs[0]
    assert.equal(afterWake.status, 'replied')
    assert.equal(afterWake.wakeMode, 'live')
    assert.ok(afterWake.wakeDelayMs < 250, `wakeDelayMs=${afterWake.wakeDelayMs}`)
    assert.equal(afterWake.disposeMs, undefined)
    assert.equal(workerDisposeCalls, 0, 'the resumed worker handle is retained, not disposed')

    await delay(650)
    const afterWait = store.snapshot().projects[0].jobs[0]
    assert.equal(workerDisposeCalls, 0, 'no delayed disposal happens after the wake')
    assert.equal(afterWait.disposeMs, undefined)
    relay.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('relay_send returns early when the user speaks while the job is in flight, and the lane reply still wakes later', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-midflight-'))
  try {
    const store = createRelayStore({ dataDir: dir })
    store.boot()
    const project = store.createProject('P1')
    store.setCoordinator(project.id, 'session-coord')
    store.addWorker(project.id, 'SITE', 'session-site')

    const listeners = new Set()
    const emit = (name, payload) => {
      for (const entry of [...listeners]) if (entry.name === name) entry.handler(payload)
    }
    const coordinatorSession = {
      id: 'session-coord',
      messages: [message('user', 'Please dispatch a job.', { kind: 'user' })],
      deriveMessages() { return this.messages },
    }
    const coordinator = {
      id: 'session-coord',
      session: coordinatorSession,
      status: 'idle',
      inbox: { nextStep: [], nextTurn: [] },
      wakes: [],
      followup(wake) { this.wakes.push(wake) },
      steer() {},
      whenIdle: () => Promise.resolve(),
    }

    let finishTurn
    const worker = {
      id: 'session-site',
      session: { id: 'session-site', messages: [], deriveMessages() { return this.messages } },
      status: 'idle',
      followup(job) {
        this.session.messages.push(job)
        this.status = 'running'
        this.turn = new Promise((resolve) => {
          finishTurn = () => {
            this.session.messages.push(message('assistant', 'WORKER-REPLY-DONE'))
            this.status = 'idle'
            resolve()
          }
        })
      },
      whenIdle() { return this.turn ?? Promise.resolve() },
      cancel() {},
    }

    const ctx = {
      on(name, handler) {
        const entry = { name, handler }
        listeners.add(entry)
        return () => { listeners.delete(entry) }
      },
      agents: {
        get: (id) => (id === 'session-coord' ? coordinator : id === 'session-site' ? worker : undefined),
        resume: async () => { throw new Error('unexpected resume') },
      },
      logger: { error: () => {} },
    }
    const relay = createRelay(ctx, store, { logger: ctx.logger })

    const pending = relay.dispatch(coordinator, 'SITE', 'Do the job.')
    let settled = false
    pending.then(() => { settled = true }, () => { settled = true })
    await delay(20)

    // A relay-sourced insert (our own wake shape) must not end the wait.
    const relaySourceMessage = message('user', 'relay wake', { kind: 'dsh-relay' })
    coordinator.inbox.nextStep.push(relaySourceMessage)
    emit('agent/inbox/inserted', { agent: coordinator, message: relaySourceMessage })
    await delay(20)
    assert.equal(settled, false, 'a non-user insert must not end the wait')

    // The user speaks to the coordinator while the worker is still running.
    const userMessage = message('user', 'Stop and answer me now.', { kind: 'user' })
    coordinator.inbox.nextStep.push(userMessage)
    emit('agent/inbox/inserted', { agent: coordinator, message: userMessage })

    const result = await pending
    assert.match(result, /still in flight/i)
    assert.match(result, /user spoke/i)
    assert.equal(coordinator.wakes.length, 0, 'no lane reply wake yet')
    assert.equal(store.snapshot().projects[0].jobs[0].status, 'inflight')

    // The worker finishes in the background: the lane reply still wakes the coordinator.
    finishTurn()
    await delay(60)
    assert.equal(coordinator.wakes.length, 1)
    assert.match(coordinator.wakes[0].content[0].text, /\[relay: lane reply from SITE @ P1\]/)
    assert.match(coordinator.wakes[0].content[0].text, /WORKER-REPLY-DONE/)
    assert.equal(store.snapshot().projects[0].jobs[0].status, 'replied')
    relay.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('relay_send queues a message to a running worker and completes when the agent goes idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-busy-running-'))
  try {
    const store = createRelayStore({ dataDir: dir })
    store.boot()
    const project = store.createProject('P1')
    store.setCoordinator(project.id, 'session-coord')
    store.addWorker(project.id, 'SITE', 'session-site')

    const coordinatorSession = {
      id: 'session-coord',
      messages: [message('user', 'Please dispatch a job.', { kind: 'user' })],
      deriveMessages() { return this.messages },
    }
    const coordinator = {
      id: 'session-coord',
      session: coordinatorSession,
      status: 'idle',
      inbox: { nextStep: [], nextTurn: [] },
      wakes: [],
      followup(wake) { this.wakes.push(wake) },
      whenIdle: () => Promise.resolve(),
    }
    let finishTurn
    const workerSession = { id: 'session-site', messages: [], deriveMessages() { return this.messages } }
    const worker = {
      id: 'session-site',
      session: workerSession,
      status: 'running',
      queued: [],
      followup(job) {
        this.queued.push(job)
        this.session.messages.push(job)
        setTimeout(() => {
          this.session.messages.push(message('assistant', 'BUSY-WORKER-REPLY-OK'))
          this.status = 'idle'
          finishTurn()
        }, 20)
      },
      whenIdle() { return new Promise((resolve) => { finishTurn = resolve }) },
      cancel() {},
    }
    const ctx = {
      agents: { get: (id) => (id === 'session-coord' ? coordinator : id === 'session-site' ? worker : undefined) },
      logger: { error: () => {} },
    }
    const relay = createRelay(ctx, store, { logger: ctx.logger })

    const result = await relay.dispatch(coordinator, 'SITE', 'Message for the busy coordinator.')
    assert.match(result, /lane reply was delivered/)
    assert.equal(worker.queued.length, 1, 'the message was queued to the running worker via followup')
    assert.match(worker.queued[0].content[0].text, /Message for the busy coordinator\./)
    assert.equal(coordinator.wakes.length, 1)
    assert.match(coordinator.wakes[0].content[0].text, /BUSY-WORKER-REPLY-OK/)
    assert.equal(store.snapshot().projects[0].jobs[0].status, 'replied')
    relay.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a message to a worker with a job in flight in the same project is queued, not refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-busy-inflight-'))
  try {
    const store = createRelayStore({ dataDir: dir })
    store.boot()
    const project = store.createProject('P1')
    store.setCoordinator(project.id, 'session-coord')
    store.addWorker(project.id, 'SITE', 'session-site')
    store.beginJob(project.id, 'SITE', 'session-site', null)

    const coordinatorSession = {
      id: 'session-coord',
      messages: [message('user', 'Please dispatch a job.', { kind: 'user' })],
      deriveMessages() { return this.messages },
    }
    const coordinator = {
      id: 'session-coord',
      session: coordinatorSession,
      status: 'idle',
      inbox: { nextStep: [], nextTurn: [] },
      wakes: [],
      followup(wake) { this.wakes.push(wake) },
      whenIdle: () => Promise.resolve(),
    }
    const queued = []
    const worker = {
      id: 'session-site',
      session: { id: 'session-site', messages: [], deriveMessages() { return this.messages } },
      status: 'running',
      followup(job) { queued.push(job) },
    }
    const ctx = {
      agents: { get: (id) => (id === 'session-coord' ? coordinator : id === 'session-site' ? worker : undefined) },
      logger: { error: () => {} },
    }
    const relay = createRelay(ctx, store, { logger: ctx.logger })

    const result = await relay.dispatch(coordinator, 'SITE', 'Extra message while busy.')
    assert.match(result, /queued/i)
    assert.equal(queued.length, 1, 'the message was queued to the busy worker inbox')
    assert.match(queued[0].content[0].text, /Extra message while busy\./)
    assert.equal(store.snapshot().projects[0].jobs.length, 1, 'no second job was recorded')
    relay.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('relay_send calls to different workers run concurrently and each wakes the coordinator', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-parallel-'))
  try {
    const store = createRelayStore({ dataDir: dir })
    store.boot()
    const project = store.createProject('P1')
    store.setCoordinator(project.id, 'session-coord')
    store.addWorker(project.id, 'SITE', 'session-site')
    store.addWorker(project.id, 'WRITER', 'session-writer')

    const coordinatorSession = {
      id: 'session-coord',
      messages: [message('user', 'Dispatch to several lanes at once.', { kind: 'user' })],
      deriveMessages() { return this.messages },
    }
    const coordinator = {
      id: 'session-coord',
      session: coordinatorSession,
      status: 'idle',
      inbox: { nextStep: [], nextTurn: [] },
      wakes: [],
      followup(wake) { this.wakes.push(wake) },
      whenIdle: () => Promise.resolve(),
    }
    let finished = 0
    const startedWhenFinished = []
    const makeWorker = (id, replyText) => {
      let finish
      return {
        id,
        session: { id, messages: [], deriveMessages() { return this.messages } },
        status: 'idle',
        followup(job) {
          startedWhenFinished.push(finished)
          this.session.messages.push(job)
          this.status = 'running'
          setTimeout(() => {
            this.session.messages.push(message('assistant', replyText))
            this.status = 'idle'
            finished += 1
            finish()
          }, 40)
        },
        whenIdle() { return new Promise((resolve) => { finish = resolve }) },
        cancel() {},
      }
    }
    const site = makeWorker('session-site', 'SITE-REPLY-OK')
    const writer = makeWorker('session-writer', 'WRITER-REPLY-OK')
    const ctx = {
      agents: {
        get: (id) => (id === 'session-coord' ? coordinator : id === 'session-site' ? site : id === 'session-writer' ? writer : undefined),
      },
      logger: { error: () => {} },
    }
    const relay = createRelay(ctx, store, { logger: ctx.logger })

    const [a, b] = await Promise.all([
      relay.dispatch(coordinator, 'SITE', 'brief SITE'),
      relay.dispatch(coordinator, 'WRITER', 'brief WRITER'),
    ])
    assert.match(a, /lane reply was delivered/)
    assert.match(b, /lane reply was delivered/)
    assert.deepEqual(startedWhenFinished, [0, 0], 'both workers were started before either finished')
    const jobs = store.snapshot().projects[0].jobs
    assert.equal(jobs.length, 2)
    assert.ok(jobs.every((job) => job.status === 'replied'))
    assert.equal(coordinator.wakes.length, 2)
    const texts = coordinator.wakes.map((wake) => wake.content[0].text).join('\n')
    assert.match(texts, /SITE-REPLY-OK/)
    assert.match(texts, /WRITER-REPLY-OK/)
    relay.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a completed plan is reported up to the coordinator of the project where its coordinator is a worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-reportup-'))
  try {
    const store = createRelayStore({ dataDir: dir })
    store.boot()
    const child = store.createProject('CHILD')
    const parent = store.createProject('PARENT')
    store.setCoordinator(child.id, 'session-coord')
    store.setCoordinator(parent.id, 'session-manager')
    store.addWorker(parent.id, 'COORDINATOR', 'session-coord')
    store.startPlan(child.id, ['one'], { maxMinutes: 10, maxDispatches: 2, maxRelayTurns: 10 })
    store.approvePlan(child.id)

    const managerWakes = []
    const manager = {
      session: { id: 'session-manager', messages: [], deriveMessages() { return this.messages } },
      status: 'idle',
      followup(wake) { managerWakes.push(wake) },
    }
    const coordinatorSession = { id: 'session-coord', messages: [], deriveMessages() { return this.messages } }
    let finishTurn
    const coordinator = {
      id: 'session-coord',
      session: coordinatorSession,
      status: 'running',
      whenIdle() {
        return new Promise((resolve) => {
          finishTurn = () => {
            coordinator.status = 'idle'
            resolve()
          }
        })
      },
      followup() {},
    }
    const ctx = {
      agents: {
        get: (id) => (id === 'session-manager' ? manager : id === 'session-coord' ? coordinator : undefined),
      },
      logger: { error: () => {} },
    }
    const relay = createRelay(ctx, store, { logger: ctx.logger })

    const plan = relay.planComplete(coordinator)
    assert.equal(plan.state, 'done')
    await delay(20)
    assert.equal(managerWakes.length, 0, 'no report is sent before the coordinator turn settles')

    coordinatorSession.messages.push(message('assistant', 'COORDINATOR-REPORT-UP-OK'))
    finishTurn()
    await delay(40)

    assert.equal(managerWakes.length, 1, 'the parent coordinator receives the report once')
    const text = managerWakes[0].content[0].text
    assert.match(text, /\[relay: coordinator report from COORDINATOR @ PARENT\]/)
    assert.match(text, /Project: PARENT/)
    assert.match(text, /COORDINATOR-REPORT-UP-OK/)
    assert.match(text, new RegExp(`plan ${plan.id} in project "CHILD" is done`))
    assert.equal(managerWakes[0].source.kind, 'dsh-relay')
    relay.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a resumed coordinator is retained when an approved plan wakes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-coord-'))
  try {
    const store = createRelayStore({ dataDir: dir })
    store.boot()
    const project = store.createProject('P1')
    store.setCoordinator(project.id, 'session-coord')
    store.startPlan(project.id, ['one'], { maxMinutes: 10, maxDispatches: 2, maxRelayTurns: 10 })

    const wakes = []
    let disposeCalls = 0
    const coordinator = {
      session: {
        id: 'session-coord',
        messages: [],
        deriveMessages() { return this.messages },
      },
      status: 'idle',
      followup(wake) { wakes.push(wake) },
    }
    const handle = {
      agent: coordinator,
      dispose: async () => { disposeCalls += 1 },
    }
    const ctx = {
      agents: {
        get: () => undefined,
        resume: async () => handle,
      },
      logger: { error: () => {} },
    }
    const relay = createRelay(ctx, store, { logger: ctx.logger })
    await relay.approvePlanFromUser(project.id)
    assert.equal(wakes.length, 1)
    assert.match(wakes[0].content[0].text, /\[relay: plan approved @ P1\]/)
    assert.equal(disposeCalls, 0, 'the resumed coordinator handle is retained, not disposed')
    assert.equal(store.snapshot().projects[0].plan.state, 'active')

    relay.stopPlanFromUser(project.id)
    relay.dispose()
    await delay(100)
    assert.equal(disposeCalls, 0, 'no delayed coordinator disposal happens')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
