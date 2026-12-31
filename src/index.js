/**
 * Session relay Host half.
 *
 * Named projects (each with its own coordinator, workers, plan and jobs), five
 * coordinator tools whose caller session resolves the project, one settings
 * route family and one slash command. The Host never contains a URL scheme,
 * outbound client, telemetry or a timer that resends a job. Every settings
 * request passes the Host's own credential fence before any state is read or
 * changed.
 */
import { createRelayStore } from './store.js'
import { createRelay } from './relay.js'

export const name = 'dsh-relay'

/** `tools` is required because apply registers the coordinator tools. */
export const inject = ['agents', 'agentPresets', 'tools']

export const ROUTE_PREFIX = '/plugins/dsh-relay'
export const STATE_PATH = `${ROUTE_PREFIX}/state`
export const ACTION_PATH = `${ROUTE_PREFIX}/action`

const BODY_CAP = 64 * 1024

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function fenceOf(connection) {
  return function fence(req) {
    try {
      if (connection === undefined || connection === null) return 403
      if (typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection(req)
        return rejection === undefined || rejection === null ? undefined : Number(rejection)
      }
      // DSH 0.3.x removed requestRejection(); admit() returns either a
      // rejection or an authenticated admission.
      if (typeof connection.admit === 'function') {
        const admission = connection.admit(req)
        if (admission !== undefined && admission !== null && typeof admission === 'object' && 'rejection' in admission) {
          return Number(admission.rejection)
        }
        return undefined
      }
      return 403
    } catch {
      return 403
    }
  }
}

async function readJsonBody(req) {
  const contentType = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw Object.assign(new Error('content-type must be application/json'), { status: 415 })
  }
  const declared = Number(req.headers?.['content-length'] ?? 0)
  if (Number.isFinite(declared) && declared > BODY_CAP) {
    throw Object.assign(new Error('request body too large'), { status: 413 })
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > BODY_CAP) throw Object.assign(new Error('request body too large'), { status: 413 })
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('body must be an object')
    return value
  } catch (error) {
    throw Object.assign(error, { status: 400 })
  }
}

/** Build the `/state` and `/action` handler. */
export function createRelayHandler(store, relay, fence) {
  return async function handle(req, res) {
    const rejection = fence(req)
    if (rejection !== undefined) {
      res.statusCode = rejection
      res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    const raw = String(req.url ?? '')
    const path = raw.split('?', 1)[0]
    try {
      if (path === STATE_PATH && req.method === 'GET') {
        sendJson(res, 200, store.view())
        return
      }
      if (path === ACTION_PATH && req.method === 'POST') {
        const body = await readJsonBody(req)
        const projectIdOf = () => {
          if (typeof body.projectId === 'string' && body.projectId !== '') return body.projectId
          const projects = store.snapshot().projects
          if (projects.length === 1) return projects[0].id
          if (projects.length === 0) throw new Error('no project exists; create a project first')
          throw new Error('projectId is required when more than one project exists')
        }
        switch (body.action) {
          case 'create-project':
            store.createProject(body.name)
            break
          case 'rename-project':
            store.renameProject(projectIdOf(), body.name)
            break
          case 'delete-project': {
            const projectId = projectIdOf()
            store.deleteProject(projectId)
            relay.forgetProject(projectId)
            break
          }
          case 'set-coordinator':
            store.setCoordinator(projectIdOf(), body.sessionId)
            break
          case 'add-worker':
            store.addWorker(projectIdOf(), body.label, body.sessionId)
            break
          case 'remove-worker':
            store.removeWorker(projectIdOf(), body.label)
            break
          case 'approve':
            await relay.approvePlanFromUser(projectIdOf())
            break
          case 'reject':
            relay.rejectPlanFromUser(projectIdOf())
            break
          case 'stop':
            relay.stopPlanFromUser(projectIdOf(), 'user stop')
            break
          default:
            sendJson(res, 400, { error: 'action must be create-project, rename-project, delete-project, set-coordinator, add-worker, remove-worker, approve, reject or stop' })
            return
        }
        sendJson(res, 200, { ok: true, ...store.view() })
        return
      }
      if (path === STATE_PATH || path === ACTION_PATH) {
        res.statusCode = 405
        res.setHeader('allow', path === STATE_PATH ? 'GET' : 'POST')
        res.end('method not allowed')
        return
      }
      res.statusCode = 404
      res.end('not found')
    } catch (error) {
      sendJson(res, error?.status ?? 400, { error: String(error?.message ?? error) })
    }
  }
}

function textOutput(render) {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: render(value) }],
  }
}

function registerTools(ctx, store, relay) {
  const tools = ctx.tools
  const register = (definition) => {
    try {
      tools.register(definition)
    } catch (error) {
      try { ctx.logger?.error?.(`[dsh-relay] tool ${definition.name} could not be registered: ${String(error?.message ?? error)}`) } catch {}
    }
  }

  register({
    name: 'relay_send',
    description:
      'Dispatch one job message to one named worker session in the calling coordinator\'s project and wait for its turn to settle. '
      + 'The lane reply returns later as a relay wake, not in this tool result. '
      + 'Independent calls made in the same step run concurrently: call relay_send for several labels at once to fan out to several lanes. Each lane reply arrives as its own relay wake when that worker settles. '
      + 'A worker whose agent is already running is not refused: the message is queued to its inbox as its next turn (the relay message is itself a wake-up signal), and a job already in flight in this project keeps the message queued without a second job; a job in flight in another project is still refused. '
      + 'If the coordinator receives a user message while the job is in flight, the call returns early so the coordinator can read and answer the user; the job keeps running and its lane reply still arrives as a relay wake. '
      + 'In Step mode the tool refuses a call from a relay-wake turn unless the calling coordinator\'s project has an active Plan.',
    parameters: {
      label: { type: 'string', required: true, description: 'Worker label inside the calling coordinator\'s project, for example SITE.' },
      message: { type: 'string', required: true, description: 'The complete one-job brief delivered to the worker unchanged.' },
    },
    output: textOutput((value) => value),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      return relay.dispatch(exec?.agent, args.label, args.message)
    },
  })

  register({
    name: 'relay_status',
    description: 'Return the calling coordinator\'s project: name, coordinator, workers, plan, recent jobs and notices.',
    parameters: {},
    output: textOutput((value) => value),
    async execute(_args, exec) {
      return relay.statusText(exec?.agent)
    },
  })

  register({
    name: 'relay_plan_start',
    description:
      'Park a plan in the calling coordinator\'s project as pending user approval. While that project has an active plan, the coordinator may dispatch from a relay-wake turn. '
      + 'The user approves it in Settings > Relay or with /relay approve in the coordinator session.',
    parameters: {
      steps: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Ordered plan steps the coordinator will execute with relay_send.',
      },
      budget: {
        type: 'object',
        additionalProperties: false,
        description: 'Optional limits. Omitted values use the project defaults.',
        properties: {
          maxDispatches: { type: 'integer', description: 'Maximum relay_send dispatches for this plan (1-1000).' },
          maxMinutes: { type: 'number', description: 'Maximum wall time in minutes (greater than 0, at most 1440).' },
          maxRelayTurns: { type: 'integer', description: 'Maximum coordinator relay-wake turns (1-1000).' },
        },
      },
    },
    output: textOutput((value) => value),
    async execute(args, exec) {
      const plan = relay.planStart(exec?.agent, args.steps, args.budget)
      return `Plan ${plan.id} is pending user approval with ${plan.steps.length} steps. The user can approve it in Settings > Relay or with /relay approve in the coordinator session.`
    },
  })

  register({
    name: 'relay_stop',
    description: 'Abort the calling coordinator\'s active plan. In-flight workers keep running and their results are ignored.',
    parameters: {
      reason: { type: 'string', description: 'Optional short reason shown on the plan.' },
    },
    output: textOutput((value) => value),
    async execute(args, exec) {
      const plan = relay.planStopFromTool(exec?.agent, args.reason)
      return `Plan ${plan.id} is stopped (${plan.reason ?? 'coordinator stop'}).`
    },
  })

  register({
    name: 'relay_plan_complete',
    description: 'Declare the calling coordinator\'s active plan complete after the coordinator has reported all steps. Only the project coordinator may call it; refused while a job is in flight.',
    parameters: {},
    output: textOutput((value) => value),
    async execute(_args, exec) {
      const plan = relay.planComplete(exec?.agent)
      return `Plan ${plan.id} is done.`
    },
  })
}

function registerCommands(ctx, relay) {
  ctx.inject(['commands'], (commandCtx) => {
    try {
      const off = commandCtx.commands.register({
        name: 'relay',
        description: 'Approve, reject, stop or inspect the session relay plan.',
        input: { hint: '<approve|reject|stop|status>' },
        async handler(invocation) {
          const sub = String(invocation?.rawInput ?? '').trim().split(/\s+/, 1)[0].toLowerCase()
          try {
            const sessionId = invocation?.agent?.session?.id
            const project = relay.projectForCoordinator(sessionId)
            if (project === null) {
              const pending = relay.pendingPlanProjects()
              const list = pending.length === 0
                ? 'No project currently has a pending plan.'
                : `Projects with a pending plan: ${pending.map((entry) => `"${entry.name}"`).join(', ')}.`
              return {
                kind: 'error',
                text: `This session is not the coordinator of any project. ${list} Use Settings > Relay, or type /relay in the coordinator session of the project you mean.`,
              }
            }
            if (sub === 'approve') {
              const plan = await relay.approvePlanFromUser(project.id)
              return { kind: 'success', text: `Relay plan ${plan.id} in project "${project.name}" approved; the coordinator was woken to begin.` }
            }
            if (sub === 'reject') {
              const plan = relay.rejectPlanFromUser(project.id)
              return { kind: 'success', text: `Relay plan ${plan.id} in project "${project.name}" rejected; it is inert.` }
            }
            if (sub === 'stop') {
              const plan = relay.stopPlanFromUser(project.id, 'user stop')
              return { kind: 'success', text: `Relay plan ${plan.id} in project "${project.name}" stopped. In-flight results will be ignored.` }
            }
            if (sub === 'status') {
              return { kind: 'success', text: relay.statusText(invocation.agent) }
            }
            return { kind: 'error', text: 'Usage: /relay approve | reject | stop | status' }
          } catch (error) {
            return { kind: 'error', text: String(error?.message ?? error) }
          }
        },
      })
      if (typeof off === 'function') {
        if (typeof commandCtx.effect === 'function') commandCtx.effect(() => off, 'dsh-relay: /relay command')
        else {
          // The registration belongs to this injected child context; nothing else to do.
        }
      }
    } catch (error) {
      try { ctx.logger?.error?.(`[dsh-relay] /relay command could not be registered: ${String(error?.message ?? error)}`) } catch {}
    }
  })
}

function registerRoute(ctx, store, relay) {
  const deps = ['webServer', 'connection']
  // 0.3.x authenticates through connection.authentication, and cordis requires
  // any fiber that calls admit() to declare that nested service. 0.2.2 has no
  // such service, and an unconditional inject would leave the route inactive
  // on the 0.2.2 runtime. ctx.get() reads without an inject requirement.
  try {
    const authentication = typeof ctx.get === 'function' ? ctx.get('connection.authentication') : undefined
    if (authentication !== undefined && authentication !== null) deps.push('connection.authentication')
  } catch {}
  ctx.inject(deps, (hostCtx) => {
    try {
      const webServer = hostCtx?.webServer
      if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return
      const fence = fenceOf(hostCtx?.connection)
      const handler = createRelayHandler(store, relay, fence)
      const register = () => webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })
      if (typeof hostCtx.effect === 'function') hostCtx.effect(register, `dsh-relay: ${ROUTE_PREFIX}`)
      else register()
    } catch (error) {
      try { ctx.logger?.error?.(`[dsh-relay] settings route could not be registered: ${String(error?.message ?? error)}`) } catch {}
    }
  })
}

/**
 * Activate the relay for one Host lifetime.
 * @param {object} ctx Host context.
 * @param {{dataDir?: string}} [config] profile row config.
 */
export function apply(ctx, config = {}) {
  if (ctx === undefined || ctx === null) return
  try {
    const store = createRelayStore({ dataDir: config?.dataDir, logger: ctx.logger })
    const booted = store.boot()
    const snapshot = store.snapshot()
    try {
      const projectNames = snapshot.projects.map((project) => project.name)
      const bootLine = `[dsh-relay] loaded roster: projects=${snapshot.projects.length} names=${JSON.stringify(projectNames)} storage=${store.storage}`
        + (booted.migrated ? ' migrated=1' : '')
        + (booted.interruptedJobs.length > 0 ? ` interruptedJobs=${booted.interruptedJobs.map((entry) => entry.jobId).join(',')}` : '')
        + (booted.stoppedPlans.length > 0 ? ` stoppedPlans=${booted.stoppedPlans.map((entry) => entry.planId).join(',')}` : '')
      process.stdout.write(`${bootLine}\n`)
    } catch {
      // Logging is optional.
    }
    const relay = createRelay(ctx, store, { logger: ctx.logger })
    if (typeof ctx.effect === 'function') ctx.effect(() => () => relay.dispose(), 'dsh-relay: relay lifecycle')
    else if (typeof ctx.on === 'function') ctx.on('dispose', () => relay.dispose())

    registerTools(ctx, store, relay)
    registerCommands(ctx, relay)
    registerRoute(ctx, store, relay)
  } catch (error) {
    try { ctx.logger?.error?.(`[dsh-relay] activation failed: ${String(error?.message ?? error)}`) } catch {}
  }
}
