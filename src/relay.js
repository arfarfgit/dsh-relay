/**
 * Relay runtime for multiple named projects.
 *
 * Tools still take no project argument: the caller coordinator's session resolves
 * the project. Consent is evaluated per coordinator session, one plan per
 * project, one in-flight job per session globally.
 *
 * The v1 worker handle disposal sat between the reply timestamp and the wake.
 * This version queues the wake first and disposes a resumed worker in the
 * background; the job record carries timing fields so a slow coordinator resume
 * can be distinguished from a slow worker release.
 */
import { randomUUID } from 'node:crypto'
import { normalizeLabel } from './store.js'

export const RELAY_SOURCE_KIND = 'dsh-relay'
export const REPLY_CAP = 4000

/** Build the complete message every wake and job must use. */
export function makeRelayMessage(text, summary) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: RELAY_SOURCE_KIND,
      form: 'notice',
      summary: String(summary ?? 'Relay message').slice(0, 120),
    },
  }
}

function textOf(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block !== null && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function lastAssistant(session) {
  try {
    const messages = session.deriveMessages()
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'assistant') return messages[index]
    }
  } catch {
    // A damaged session must not be hidden behind a thrown read.
  }
  return undefined
}

/**
 * The last turn origin the model has received: the user's own message or a relay
 * wake. Injected context (runtime-context, skill-catalog, time-context, ...) also
 * arrives as user-role messages, so it must not hide the origin.
 */
export function lastTurnOrigin(session) {
  try {
    const messages = session.deriveMessages()
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message.role !== 'user') continue
      if (message.source?.kind === 'user') return { kind: 'user', message }
      if (message.source?.kind === RELAY_SOURCE_KIND) return { kind: 'relay', message }
    }
  } catch {
    // Refuse on a read failure rather than guessing the turn's origin.
  }
  return undefined
}

/** True when the last turn origin is a relay wake, not the user's own words. */
export function isRelayWake(session) {
  return lastTurnOrigin(session)?.kind === 'relay'
}

function capReply(text) {
  if (text.length <= REPLY_CAP) return text
  return `${text.slice(0, REPLY_CAP)}\n… (truncated; read the worker session for the full reply)`
}

function planProgressText(project) {
  const total = project.plan.steps.length
  const dispatched = project.plan.dispatches
  const base = `Plan progress: ${dispatched} of ${total} declared steps dispatched.`
  if (dispatched >= total) {
    return `${base} All declared steps have been dispatched. Call relay_plan_complete when the work is done.`
  }
  return `${base} Continue with the next step using relay_send (independent steps can be dispatched together in one step); after it returns, end your turn without polling.`
}

/**
 * Create the relay for one Host plugin instance.
 * @param {object} ctx Host context.
 * @param {object} store relay store.
 * @param {{logger?: object}} [options]
 */
export function createRelay(ctx, store, options = {}) {
  const logger = options.logger ?? ctx.logger
  const deadlineTimers = new Map()
  // Resumed agents are kept attached to this Host lifetime. Disposing a
  // resumed agent emits session/disposed and removes its row from the GUI, so
  // the relay retains the handle instead. Memory tradeoff: one live agent per
  // resumed worker/coordinator session.
  const retainedAgents = new Map()

  const logError = (message, error) => {
    try {
      logger?.error?.(`[dsh-relay] ${message}${error === undefined ? '' : `: ${String(error?.message ?? error)}`}`)
    } catch {
      // Logging is optional.
    }
  }

  const mountDefaultPreset = async (agentCtx) => {
    try {
      if (typeof ctx.agentPresets?.resolve !== 'function' || typeof ctx.agentPresets?.mount !== 'function') return null
      const preset = await ctx.agentPresets.resolve()
      if (preset?.id === undefined) return null
      await ctx.agentPresets.mount(agentCtx, preset.id)
      return preset.id
    } catch (error) {
      logError('could not mount the default preset', error)
      return null
    }
  }

  /** Find a live agent, or resume the persisted session and report ownership. */
  const ensureAgent = async (sessionId) => {
    const live = ctx.agents.get(sessionId)
    if (live !== undefined) return { agent: live, handle: null, mode: 'live' }
    if (typeof ctx.agents.resume !== 'function') throw new Error('agent resume is unavailable on this Host')
    const handle = await ctx.agents.resume({
      resumeSessionId: sessionId,
      setup: async (agentCtx) => {
        await mountDefaultPreset(agentCtx)
      },
    })
    return { agent: handle.agent, handle, mode: 'resume' }
  }

  const currentProject = (projectId) => store.snapshot().projects.find((project) => project.id === projectId)

  const resolveProject = (callerAgent) => {
    if (callerAgent === undefined || callerAgent === null) {
      throw new Error('this tool must be called by the coordinator agent')
    }
    const project = store.projectForCoordinator(callerAgent.session.id)
    if (project === null) throw new Error('this session is not the coordinator of any project')
    return project
  }

  const clearDeadline = (projectId) => {
    const timer = deadlineTimers.get(projectId)
    if (timer !== undefined) {
      clearTimeout(timer)
      deadlineTimers.delete(projectId)
    }
  }

  const clearAllDeadlines = () => {
    for (const timer of deadlineTimers.values()) clearTimeout(timer)
    deadlineTimers.clear()
  }

  const wakeCoordinator = async (projectId, text, summary) => {
    const project = currentProject(projectId)
    if (project === undefined) throw new Error('project not found')
    if (project.coordinator === null) throw new Error(`project "${project.name}" has no coordinator`)
    const started = Date.now()
    const message = makeRelayMessage(text, summary)
    const live = ctx.agents.get(project.coordinator)
    if (live !== undefined) {
      live.followup(message)
      return { mode: 'live', ms: Date.now() - started, sessionId: project.coordinator }
    }
    const ensured = await ensureAgent(project.coordinator)
    // Keep the resumed coordinator attached: its GUI row must survive the wake.
    if (ensured.handle !== null) retainedAgents.set(project.coordinator, ensured.handle)
    ensured.agent.followup(message)
    return { mode: 'resume', ms: Date.now() - started, sessionId: project.coordinator }
  }

  const armDeadline = (projectId) => {
    clearDeadline(projectId)
    const project = currentProject(projectId)
    if (project === undefined || project.plan.state !== 'active' || typeof project.plan.startedAt !== 'string') return
    const remaining = project.plan.budget.maxMinutes * 60000 - store.planElapsedMs(project.plan)
    if (remaining <= 0) {
      handleDeadline(projectId)
      return
    }
    const timer = setTimeout(() => handleDeadline(projectId), Math.min(remaining + 25, 2_147_000_000))
    deadlineTimers.set(projectId, timer)
    if (typeof timer.unref === 'function') timer.unref()
  }

  const handleDeadline = (projectId) => {
    deadlineTimers.delete(projectId)
    const project = currentProject(projectId)
    if (project === undefined || project.plan.state !== 'active') return
    if (store.planElapsedMs(project.plan) < project.plan.budget.maxMinutes * 60000) {
      armDeadline(projectId)
      return
    }
    let stopped = null
    try {
      stopped = store.stopPlanForBudget(projectId, 'budget: max wall time')
    } catch (error) {
      logError('could not stop a plan at its wall-time budget', error)
      return
    }
    if (stopped === null) return
    clearDeadline(projectId)
    const text = [
      `[relay: plan stopped @ ${project.name}]`,
      `Project: ${project.name}`,
      `Plan ${stopped.id} was stopped: budget: max wall time. Do not dispatch again. Report the stop to the user.`,
    ].join('\n')
    void wakeCoordinator(projectId, text, `Plan stopped: ${project.name}`).catch((error) => logError('could not tell the coordinator the plan stopped', error))
  }

  const retainWorker = (ensured, worker) => {
    if (ensured.handle !== null) retainedAgents.set(worker.sessionId, ensured.handle)
  }

  const wakeTextForReply = (project, worker, job, reply, planActive) => {
    const body = reply === '' ? '(the worker produced no assistant text; read its session)' : reply
    const lines = [
      `[relay: lane reply from ${worker.label} @ ${project.name}]`,
      `Project: ${project.name}`,
      '',
      body,
      '',
      `Worker session: ${worker.sessionId} (job ${job.id}).`,
    ]
    if (planActive) lines.push(planProgressText(project))
    return lines.join('\n')
  }

  const isUserSpeech = (message) => message !== null && message !== undefined
    && message.role === 'user' && message.source?.kind === 'user'

  const sameAgent = (a, b) => a === b || (a !== undefined && a !== null && b !== undefined && b !== null && a.id !== undefined && a.id === b.id)

  /**
   * Wait for the worker's turn to settle, or return early when the coordinator
   * receives a user-authored message while the job is in flight. The relay must
   * not leave the coordinator deaf during a long job: a user message opens the
   * wait so the coordinator's next step can read it, while the job keeps running.
   */
  const waitForWorker = (workerAgent, coordinatorAgent) => new Promise((resolve) => {
    let settled = false
    let off
    const finish = (value) => {
      if (settled) return
      settled = true
      if (typeof off === 'function') {
        try { off() } catch {}
      }
      resolve(value)
    }
    const inbox = coordinatorAgent !== undefined && coordinatorAgent !== null ? coordinatorAgent.inbox : undefined
    if (inbox !== undefined && inbox !== null && typeof ctx.on === 'function') {
      try {
        off = ctx.on('agent/inbox/inserted', ({ agent: insertedAgent, message }) => {
          if (sameAgent(insertedAgent, coordinatorAgent) && isUserSpeech(message)) finish({ kind: 'user' })
        })
      } catch (error) {
        logError('could not watch the coordinator inbox', error)
      }
      // Subscribe before reading pending input so an arrival cannot fall between them.
      const pending = [
        ...(Array.isArray(inbox.nextStep) ? inbox.nextStep : []),
        ...(Array.isArray(inbox.nextTurn) ? inbox.nextTurn : []),
      ]
      if (pending.some(isUserSpeech)) {
        finish({ kind: 'user' })
        return
      }
    }
    workerAgent.whenIdle().then(
      () => finish({ kind: 'idle' }),
      (error) => finish({ kind: 'error', error }),
    )
  })

  const sendJob = async (project, worker, text, planId, coordinator) => {
    const label = worker.label
    const started = store.beginJob(project.id, label, worker.sessionId, planId)
    if (!started.ok) throw new Error(started.error)
    const job = started.job

    let ensured
    try {
      ensured = await ensureAgent(worker.sessionId)
      retainWorker(ensured, worker)
      // A running worker is not refused: followup queues the message as its
      // next turn and whenIdle waits for the whole agent (the current turn and
      // the queued one). The relay message is also a wake-up signal.
    } catch (error) {
      store.markJobInterrupted(project.id, job.id, String(error?.message ?? error))
      throw new Error(`could not wake worker ${label}: ${String(error?.message ?? error)}`)
    }

    const agent = ensured.agent
    const beforeAssistantId = lastAssistant(agent.session)?.id
    let waitOutcome
    try {
      agent.followup(makeRelayMessage(text, `Relay job for ${label} @ ${project.name}`))
      waitOutcome = await waitForWorker(agent, coordinator)
    } catch (error) {
      store.markJobInterrupted(project.id, job.id, String(error?.message ?? error))
      try { agent.cancel({ kind: 'relay-error' }) } catch {}
      throw new Error(`job ${job.id} to ${label} was interrupted: ${String(error?.message ?? error)}`)
    }
    if (waitOutcome.kind === 'error') {
      const error = waitOutcome.error
      store.markJobInterrupted(project.id, job.id, String(error?.message ?? error))
      try { agent.cancel({ kind: 'relay-error' }) } catch {}
      throw new Error(`job ${job.id} to ${label} was interrupted: ${String(error?.message ?? error)}`)
    }

    /** Deliver the worker's reply to the coordinator (lane reply wake or withheld notice). */
    const finishJob = async () => {
      const finalAssistant = lastAssistant(agent.session)
      const fresh = finalAssistant !== undefined && finalAssistant.id !== beforeAssistantId
      const reply = capReply(fresh ? textOf(finalAssistant) : '')
      const repliedJob = store.markJobReplied(project.id, job.id)
      const repliedAtMs = Date.parse(repliedJob.repliedAt)
      const after = currentProject(project.id)
      if (after === undefined) {
        throw new Error('the project disappeared while the job was running')
      }

      if (job.planId !== null) {
        if (after.plan.state !== 'active' || after.plan.id !== job.planId) {
          return `Job ${job.id} to ${label} completed, but the plan in project "${after.name}" is no longer active; its result was withheld. Report the stop to the user and end your turn.`
        }
        const reserved = store.reserveRelayTurn(project.id, job.planId)
        if (!reserved.ok) {
          clearDeadline(project.id)
          return `Job ${job.id} to ${label} completed, but the plan in project "${after.name}" stopped (${reserved.reason}); its result was withheld. Report the stop to the user and end your turn.`
        }
        const freshProject = currentProject(project.id)
        if (freshProject === undefined) {
          throw new Error('the project disappeared while the wake was being prepared')
        }
        const wakeText = wakeTextForReply(freshProject, worker, job, reply, true)
        let wake
        try {
          wake = await wakeCoordinator(project.id, wakeText, `Lane reply from ${label} @ ${freshProject.name}`)
          try {
            store.setJobWake(project.id, job.id, {
              mode: wake.mode,
              wakeAt: new Date().toISOString(),
              wakeDelayMs: Date.now() - repliedAtMs,
              wakeMs: wake.ms,
            })
          } catch (error) {
            logError('could not record the job wake timing', error)
          }
        } catch (error) {
          logError('could not wake the coordinator with a lane reply', error)
          return `Job ${job.id} to ${label} completed in project "${freshProject.name}", but the coordinator wake failed: ${String(error?.message ?? error)}`
        }
        return `Job ${job.id} to ${label} completed; its lane reply was delivered to the coordinator as a relay wake. End your turn now; the next relay wake continues the plan.`
      }

      const wakeText = wakeTextForReply(after, worker, job, reply, false)
      try {
        const wake = await wakeCoordinator(project.id, wakeText, `Lane reply from ${label} @ ${after.name}`)
        try {
          store.setJobWake(project.id, job.id, {
            mode: wake.mode,
            wakeAt: new Date().toISOString(),
            wakeDelayMs: Date.now() - repliedAtMs,
            wakeMs: wake.ms,
          })
        } catch (error) {
          logError('could not record the job wake timing', error)
        }
      } catch (error) {
        logError('could not wake the coordinator with a lane reply', error)
        return `Job ${job.id} to ${label} completed in project "${after.name}", but the coordinator wake failed: ${String(error?.message ?? error)}`
      }
      return `Job ${job.id} to ${label} completed; its lane reply was delivered to the coordinator as a relay wake. End your turn now; the lane reply arrives as a relay wake.`
    }

    if (waitOutcome.kind === 'user') {
      // The coordinator got a user message while the job is in flight: return to
      // the coordinator now so it can read and answer, and let the job finish in
      // the background. Its lane reply (or withheld notice) still wakes the
      // coordinator when the worker settles.
      const continueAfterUser = async () => {
        try {
          await agent.whenIdle()
        } catch (error) {
          store.markJobInterrupted(project.id, job.id, String(error?.message ?? error))
          try { agent.cancel({ kind: 'relay-error' }) } catch {}
          logError(`job ${job.id} to ${label} failed after the user spoke`, error)
          return
        }
        const outcomeText = await finishJob()
        if (typeof outcomeText === 'string' && outcomeText.includes('withheld')) {
          try {
            await wakeCoordinator(project.id, `[relay: job ${job.id} to ${label} @ ${project.name}]\n${outcomeText}`, `Job ${job.id} @ ${project.name}`)
          } catch (error) {
            logError('could not tell the coordinator a withheld job result', error)
          }
        }
      }
      void continueAfterUser().catch((error) => logError(`the in-flight job ${job.id} to ${label} could not be finished after the user spoke`, error))
      return [
        `Job ${job.id} to ${label} is still in flight in project "${project.name}".`,
        'The user spoke to you while the job was running, so relay_send returned early: read and answer the user\'s message now.',
        'If the message is not in this step, end your turn — it arrives as your next turn.',
        'The worker keeps running; its lane reply will still arrive as a relay wake when it finishes. Do not call wait_agent or poll.',
      ].join('\n')
    }
    return finishJob()
  }

  /**
   * Deliver a message to a busy worker's inbox as its next turn: the relay
   * message is itself a wake-up signal, so a busy worker is not refused.
   */
  const queueToWorker = async (project, worker, text) => {
    let agent = ctx.agents.get(worker.sessionId)
    if (agent === undefined) {
      const ensured = await ensureAgent(worker.sessionId)
      retainWorker(ensured, worker)
      agent = ensured.agent
    }
    agent.followup(makeRelayMessage(text, `Queued message for ${worker.label} @ ${project.name}`))
  }

  /**
   * Dispatch one job. The caller's session resolves the project and carries the
   * per-project consent gate.
   */
  const dispatch = async (callerAgent, labelValue, message) => {
    const project = resolveProject(callerAgent)
    if (typeof message !== 'string' || message.trim() === '') throw new Error('message must be a non-empty string')
    const label = normalizeLabel(labelValue)
    if (label === undefined) throw new Error('label is not valid')
    const worker = project.workers.find((entry) => entry.label === label)
    if (worker === undefined) throw new Error(`no worker labelled ${label} in project "${project.name}"`)

    const planActive = project.plan.state === 'active'
    if (!planActive) {
      const origin = lastTurnOrigin(callerAgent.session)
      if (origin === undefined || origin.kind !== 'user') {
        throw new Error(
          `consent gate: Step mode refuses relay_send from a relay-wake turn in project "${project.name}". Report the lane reply to the user and wait for the user to speak again, or approve an active plan.`,
        )
      }
    }

    const busy = store.inflightForSession(worker.sessionId)
    if (busy !== null && busy.projectId !== project.id) {
      throw new Error(`worker ${label} is busy: session ${worker.sessionId} has a job in flight in project "${busy.projectName}"`)
    }
    if (busy !== null) {
      // Same-project job already in flight: queue the message as the worker's
      // next turn instead of refusing. No second job is recorded; the
      // in-flight job's lane reply wake still arrives when the worker settles.
      await queueToWorker(project, worker, message)
      return [
        `Job to ${label} in project "${project.name}" was queued, not started as a new job: the worker already has a job in flight.`,
        'The message is in its inbox and becomes its next turn after the current one; no new job was recorded.',
        'The in-flight job\'s lane reply wake still arrives when the worker settles. End your turn without polling.',
      ].join(' ')
    }
    const planId = planActive ? project.plan.id : null
    return sendJob(project, worker, message, planId, callerAgent)
  }

  const statusObject = (callerAgent) => {
    const project = resolveProject(callerAgent)
    return {
      project: {
        id: project.id,
        name: project.name,
        coordinator: project.coordinator,
        workers: project.workers,
        plan: project.plan,
        jobs: project.jobs.slice(-20),
        notices: project.notices.slice(-5),
      },
      storage: store.storage,
    }
  }

  const statusText = (callerAgent) => JSON.stringify(statusObject(callerAgent), null, 2)

  const planStart = (callerAgent, steps, budget) => {
    const project = resolveProject(callerAgent)
    return store.startPlan(project.id, steps, budget)
  }

  /** Projects in which this session is listed as a worker (its "parent" projects). */
  const parentProjectsFor = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    return store.snapshot().projects.filter((entry) => entry.workers.some((worker) => worker.sessionId === sessionId))
  }

  /**
   * Report a finished plan up to the coordinator(s) of the project(s) where the
   * calling coordinator is itself a worker. The report is the coordinator's
   * final assistant text; relay_plan_complete is a tool call inside the turn, so
   * the text is read once the turn settles (whenIdle), never before.
   */
  const reportPlanUp = (callerAgent, project, plan) => {
    const sessionId = callerAgent?.session?.id
    const parents = parentProjectsFor(sessionId)
    if (parents.length === 0) return
    const settle = typeof callerAgent?.whenIdle === 'function' ? callerAgent.whenIdle() : Promise.resolve()
    const deliver = async () => {
      try {
        await settle
      } catch {
        // A rejected idle wait must not hide the report; read what the session has.
      }
      const reply = capReply(textOf(lastAssistant(callerAgent.session)))
      const body = reply === '' ? '(the coordinator produced no assistant text; read its session)' : reply
      for (const parent of parents) {
        const worker = parent.workers.find((entry) => entry.sessionId === sessionId)
        const label = worker === undefined ? project.name : worker.label
        const text = [
          `[relay: coordinator report from ${label} @ ${parent.name}]`,
          `Project: ${parent.name}`,
          '',
          body,
          '',
          `Coordinator session: ${sessionId} (plan ${plan.id} in project "${project.name}" is ${plan.state}).`,
        ].join('\n')
        try {
          await wakeCoordinator(parent.id, text, `Coordinator report from ${label} @ ${parent.name}`)
        } catch (error) {
          logError('could not wake the parent coordinator with a plan report', error)
        }
      }
    }
    void deliver().catch((error) => logError('could not deliver a plan report', error))
  }

  const planComplete = (callerAgent) => {
    const project = resolveProject(callerAgent)
    const plan = store.completePlan(project.id)
    clearDeadline(project.id)
    reportPlanUp(callerAgent, project, plan)
    return plan
  }

  const planStopFromTool = (callerAgent, reason) => {
    const project = resolveProject(callerAgent)
    const plan = store.stopPlan(project.id, reason)
    clearDeadline(project.id)
    return plan
  }

  const approvePlanFromUser = async (projectId) => {
    const before = currentProject(projectId)
    if (before === undefined) throw new Error('project not found')
    const plan = store.approvePlan(projectId)
    armDeadline(projectId)
    const reserved = store.reserveRelayTurn(projectId, plan.id)
    if (!reserved.ok) {
      clearDeadline(projectId)
      throw new Error(`plan could not start: ${reserved.reason}`)
    }
    const steps = plan.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')
    const text = [
      `[relay: plan approved @ ${before.name}]`,
      `Project: ${before.name}`,
      `Plan ${plan.id} is active.`,
      'Steps:',
      steps,
      `Budget: maxDispatches=${plan.budget.maxDispatches}, maxMinutes=${plan.budget.maxMinutes}, maxRelayTurns=${plan.budget.maxRelayTurns}.`,
      'Execute the steps with relay_send. Steps that do not depend on each other can be dispatched together: call relay_send for several labels in the same step and they run concurrently. After the relay_send calls return, end your turn without calling wait_agent or any polling tool; each lane reply arrives as a relay wake. Do not ask the user questions during the plan. When all steps are done, call relay_plan_complete.',
    ].join('\n')
    try {
      await wakeCoordinator(projectId, text, `Plan approved: ${before.name}`)
    } catch (error) {
      try { store.stopPlan(projectId, 'coordinator wake failed') } catch {}
      clearDeadline(projectId)
      throw error
    }
    armDeadline(projectId)
    return plan
  }

  const rejectPlanFromUser = (projectId) => {
    const plan = store.rejectPlan(projectId)
    clearDeadline(projectId)
    return plan
  }

  const stopPlanFromUser = (projectId, reason = 'user stop') => {
    const plan = store.stopPlan(projectId, reason)
    clearDeadline(projectId)
    return plan
  }

  const forgetProject = (projectId) => {
    clearDeadline(projectId)
  }

  const dispose = () => {
    clearAllDeadlines()
    // Do not dispose retained handles here. They are owned by the plugin's
    // context and Cordis will release them on profile shutdown/unload. During
    // the Host lifetime they stay attached so their sidebar rows remain.
    retainedAgents.clear()
  }

  return {
    dispatch,
    statusObject,
    statusText,
    planStart,
    planComplete,
    planStopFromTool,
    approvePlanFromUser,
    rejectPlanFromUser,
    stopPlanFromUser,
    forgetProject,
    dispose,
    // exported through the returned object for focused tests
    isRelayWake: (session) => isRelayWake(session),
    projectForCoordinator: (sessionId) => store.projectForCoordinator(sessionId),
    pendingPlanProjects: () => store.pendingPlanProjects(),
  }
}
