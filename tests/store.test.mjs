import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRelayStore } from '../src/store.js'

const fixture = fileURLToPath(new URL('./fixtures/relay-v1-2026-12-15.json', import.meta.url))

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-store-'))
  const store = createRelayStore({ dataDir: dir })
  store.boot()
  return { dir, store }
}

function oneProject(store, name = 'TEST') {
  return store.createProject(name).id
}

test('projects, plan and jobs survive a new store on the same directory', () => {
  const { dir, store } = fresh()
  try {
    const projectId = oneProject(store)
    store.setCoordinator(projectId, 'session-coord')
    store.addWorker(projectId, 'site', 'session-site')
    store.startPlan(projectId, ['one', 'two'], { maxDispatches: 2, maxMinutes: 5, maxRelayTurns: 5 })
    store.approvePlan(projectId)
    const now = store.snapshot().projects[0]
    const job = store.beginJob(projectId, 'SITE', 'session-site', now.plan.id)
    assert.equal(job.ok, true)
    store.markJobReplied(projectId, job.job.id)
    store.completePlan(projectId)

    const second = createRelayStore({ dataDir: dir })
    second.boot()
    const state = second.snapshot()
    assert.equal(state.version, 2)
    assert.equal(state.projects.length, 1)
    assert.equal(state.projects[0].coordinator, 'session-coord')
    assert.deepEqual(state.projects[0].workers, [{ label: 'SITE', sessionId: 'session-site' }])
    assert.equal(state.projects[0].plan.state, 'done')
    assert.equal(state.projects[0].jobs[0].status, 'replied')
    const raw = JSON.parse(readFileSync(join(dir, 'relay.json'), 'utf8'))
    assert.equal(raw.version, 2)
    assert.equal(raw.projects.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('one in-flight job per worker and restart interruption', () => {
  const { dir, store } = fresh()
  try {
    const projectId = oneProject(store)
    store.setCoordinator(projectId, 'session-coord')
    store.addWorker(projectId, 'SITE', 'session-site')
    const first = store.beginJob(projectId, 'SITE', 'session-site', null)
    assert.equal(first.ok, true)
    const second = store.beginJob(projectId, 'SITE', 'session-site', null)
    assert.equal(second.ok, false)
    assert.match(second.error, /already has a job in flight/)

    const reloaded = createRelayStore({ dataDir: dir })
    const booted = reloaded.boot()
    assert.equal(booted.interruptedJobs.length, 1)
    assert.equal(booted.interruptedJobs[0].jobId, first.job.id)
    assert.equal(reloaded.snapshot().projects[0].jobs[0].status, 'interrupted')
    assert.match(reloaded.snapshot().projects[0].notices.at(-1).text, /not re-sent/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an active plan is stopped on boot', () => {
  const { dir, store } = fresh()
  try {
    const projectId = oneProject(store)
    store.setCoordinator(projectId, 'session-coord')
    store.startPlan(projectId, ['one'], {})
    store.approvePlan(projectId)
    const reloaded = createRelayStore({ dataDir: dir })
    const booted = reloaded.boot()
    assert.equal(booted.stoppedPlans.length, 1)
    assert.equal(reloaded.snapshot().projects[0].plan.state, 'stopped')
    assert.equal(reloaded.snapshot().projects[0].plan.reason, 'host restarted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a plan cannot complete while a job is in flight', () => {
  const { dir, store } = fresh()
  try {
    const projectId = oneProject(store)
    store.setCoordinator(projectId, 'session-coord')
    store.addWorker(projectId, 'SITE', 'session-site')
    store.startPlan(projectId, ['one'], {})
    store.approvePlan(projectId)
    const plan = store.snapshot().projects[0].plan
    const started = store.beginJob(projectId, 'SITE', 'session-site', plan.id)
    assert.equal(started.ok, true)
    assert.throws(
      () => store.completePlan(projectId),
      /cannot complete the plan while a worker is still running; wait for its reply or stop it/,
    )
    assert.equal(store.snapshot().projects[0].plan.state, 'active')
    store.markJobReplied(projectId, started.job.id)
    const done = store.completePlan(projectId)
    assert.equal(done.state, 'done')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a pending plan can be rejected and is inert', () => {
  const { dir, store } = fresh()
  try {
    const projectId = oneProject(store)
    store.setCoordinator(projectId, 'session-coord')
    store.startPlan(projectId, ['one'], {})
    store.rejectPlan(projectId)
    const rejected = store.snapshot().projects[0].plan
    assert.equal(rejected.state, 'inactive')
    assert.equal(rejected.reason, 'rejected')
    assert.equal(rejected.dispatches, 0)
    const next = store.startPlan(projectId, ['two'], {})
    assert.equal(next.state, 'pending')
    assert.equal(next.steps[0], 'two')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the saved v1 profile file migrates losslessly to one Default project', () => {
  const { dir } = fresh()
  try {
    const path = join(dir, 'relay.json')
    const rawV1 = JSON.parse(readFileSync(fixture, 'utf8'))
    writeFileSync(path, JSON.stringify(rawV1, null, 2))
    const store = createRelayStore({ dataDir: dir })
    const booted = store.boot()
    assert.equal(booted.migrated, true)
    const state = store.snapshot()
    assert.equal(state.version, 2)
    assert.equal(state.projects.length, 1)
    const project = state.projects[0]
    assert.equal(project.name, 'Default project')
    assert.equal(project.coordinator, rawV1.coordinator)
    assert.deepEqual(project.workers, rawV1.workers)
    assert.equal(project.jobs.length, rawV1.jobs.length)
    assert.deepEqual(project.jobs.map((job) => ({ id: job.id, status: job.status, repliedAt: job.repliedAt, sentAt: job.sentAt })), rawV1.jobs.map((job) => ({ id: job.id, status: job.status, repliedAt: job.repliedAt, sentAt: job.sentAt })))
    assert.equal(project.plan.state, rawV1.plan.state)
    assert.equal(project.plan.budget.maxDispatches, rawV1.plan.budget.maxDispatches)
    const written = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(written.version, 2)
    assert.equal(written.projects.length, 1)
    assert.equal(written.projects[0].jobs.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('names are unique case-insensitively and a session fronts at most one project', () => {
  const { dir, store } = fresh()
  try {
    const p1 = oneProject(store, 'Project A')
    const p2 = oneProject(store, 'Project B')
    assert.throws(() => store.createProject(' project a '), /already exists/)
    store.setCoordinator(p1, 'session-coord-1')
    assert.throws(() => store.setCoordinator(p2, 'session-coord-1'), /already the coordinator of project "Project A"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('labels are per project, but a session has one in-flight job globally', () => {
  const { dir, store } = fresh()
  try {
    const p1 = oneProject(store, 'P1')
    const p2 = oneProject(store, 'P2')
    store.setCoordinator(p1, 'session-coord-1')
    store.setCoordinator(p2, 'session-coord-2')
    store.addWorker(p1, 'SITE', 'session-shared')
    store.addWorker(p2, 'SITE', 'session-shared')
    const first = store.beginJob(p1, 'SITE', 'session-shared', null)
    assert.equal(first.ok, true)
    const second = store.beginJob(p2, 'SITE', 'session-shared', null)
    assert.equal(second.ok, false)
    assert.match(second.error, /has a job in flight in project "P1"/)
    store.markJobReplied(p1, first.job.id)
    const third = store.beginJob(p2, 'SITE', 'session-shared', null)
    assert.equal(third.ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a project with an in-flight job cannot be deleted or have its coordinator changed', () => {
  const { dir, store } = fresh()
  try {
    const projectId = oneProject(store, 'P1')
    store.setCoordinator(projectId, 'session-coord-1')
    store.addWorker(projectId, 'SITE', 'session-site')
    const job = store.beginJob(projectId, 'SITE', 'session-site', null)
    assert.equal(job.ok, true)
    assert.throws(() => store.deleteProject(projectId), /while a job is in flight/)
    assert.throws(() => store.setCoordinator(projectId, 'session-coord-2'), /while a job is in flight/)
    store.markJobReplied(projectId, job.job.id)
    assert.doesNotThrow(() => store.deleteProject(projectId))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a malformed document is not overwritten by boot', () => {
  const { dir, store } = fresh()
  try {
    oneProject(store)
    const path = join(dir, 'relay.json')
    writeFileSync(path, '{not json')
    const broken = createRelayStore({ dataDir: dir })
    broken.boot()
    assert.match(broken.view().loadError, /rejected|could not/)
    assert.equal(readFileSync(path, 'utf8'), '{not json')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
