/**
 * Disposable acceptance driver. It lives only in the throwaway scratch DSH_HOME.
 *
 * It creates dummy sessions through the same host controller the Web client uses,
 * sends user-role prompts, forces named tool calls, executes slash commands, and
 * inspects/resumes sessions for evidence. It is not part of the relay package.
 */
import { randomUUID } from 'node:crypto'

export const name = 'relay-test-driver'
export const inject = ['agents', 'agentPresets', 'tools', 'commands']

const ROOT = '/relay-test-driver'
const BODY_CAP = 2 * 1024 * 1024

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function fenceOf(connection) {
  return (req) => {
    try {
      if (connection === undefined || connection === null) return 403
      if (typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection(req)
        return rejection === undefined || rejection === null ? undefined : Number(rejection)
      }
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

async function readJson(req) {
  const contentType = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') throw Object.assign(new Error('content-type must be application/json'), { status: 415 })
  const declared = Number(req.headers?.['content-length'] ?? 0)
  if (Number.isFinite(declared) && declared > BODY_CAP) throw Object.assign(new Error('body too large'), { status: 413 })
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > BODY_CAP) throw Object.assign(new Error('body too large'), { status: 413 })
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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function textOfMessage(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block !== null && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function messagesOf(session) {
  return session.deriveMessages().map((message) => ({
    id: message.id,
    role: message.role,
    source: message.source,
    text: textOfMessage(message),
  }))
}

function lastAssistantId(session) {
  const messages = session.deriveMessages()
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'assistant') return messages[index].id
  }
  return null
}

export function apply(ctx) {
  let current = null
  let hostConnection
  const sessionController = () => {
    const service = typeof ctx.get === 'function' ? ctx.get('sessionController') : ctx.sessionController
    if (service === undefined || service === null) throw new Error('sessionController service is unavailable')
    return service
  }
  try { process.stdout.write('[relay-test-driver] apply\n') } catch {}
  const mountDefaultPreset = async (agentCtx) => {
    try {
      const preset = await ctx.agentPresets.resolve()
      if (preset?.id !== undefined) await ctx.agentPresets.mount(agentCtx, preset.id)
    } catch {
      // The driver reports the problem through the session result.
    }
  }

  const waitForNewAssistant = async (sessionId, beforeSeq, beforeAssistant, timeoutMs = 180000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const agent = ctx.agents.get(sessionId)
      if (agent !== undefined) {
        const session = agent.session
        const assistant = lastAssistantId(session)
        if (session.seq > beforeSeq && assistant !== beforeAssistant && agent.status === 'idle') return agent
      }
      await delay(150)
    }
    throw new Error(`timed out waiting for a new assistant message in ${sessionId}`)
  }

  const promptUser = async (sessionId, text, wait = true) => {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      const handle = await ctx.agents.resume({
        resumeSessionId: sessionId,
        setup: async (agentCtx) => { await mountDefaultPreset(agentCtx) },
      })
      current = handle
    }
    const live = ctx.agents.get(sessionId)
    if (live === undefined) throw new Error(`session ${sessionId} is not live after resume`)
    const beforeSeq = live.session.seq
    const beforeAssistant = lastAssistantId(live.session)
    const requestId = randomUUID()
    await sessionController().prompt(
      { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
      new AbortController().signal,
    )
    if (wait) await waitForNewAssistant(sessionId, beforeSeq, beforeAssistant)
    return { sessionId, accepted: true }
  }

  const createSession = async (name, prompt, cwd, workspaceTitle) => {
    let created
    let workspaceId
    if (typeof workspaceTitle === 'string' && workspaceTitle !== '') {
      const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : ctx.workspaceRegistry
      if (registry === undefined || registry === null || typeof registry.create !== 'function') {
        throw new Error('workspaceRegistry service is unavailable')
      }
      const workspace = await registry.create(cwd, workspaceTitle)
      workspaceId = workspace.id
      created = await sessionController().create({ workspaceId: workspace.id })
    } else {
      created = await sessionController().create({ cwd })
    }
    const sessionId = created.sessionId
    if (typeof name === 'string' && name !== '') {
      try { await sessionController().rename({ sessionId, title: name }) } catch {}
    }
    if (typeof prompt === 'string' && prompt !== '') await promptUser(sessionId, prompt, true)
    return { sessionId, title: name ?? null, agentPreset: created.agentPreset ?? null, ...(workspaceId === undefined ? {} : { workspaceId }) }
  }

  const sessionView = async (sessionId) => {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return { live: false, sessionId, messages: [] }
    return {
      live: true,
      sessionId,
      status: agent.status,
      seq: agent.session.seq,
      messages: messagesOf(agent.session),
    }
  }

  const handler = async (req, res) => {
    const rejection = fenceOf(hostConnection)(req)
    if (rejection !== undefined) {
      res.statusCode = rejection
      res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    const raw = String(req.url ?? '')
    const path = raw.split('?', 1)[0]
    try {
      if (path === `${ROOT}/state` && req.method === 'GET') {
        const live = []
        for (const agent of ctx.agents.list()) {
          const id = agent.session.id
          const currentAgent = ctx.agents.get(id)
          live.push({ sessionId: id, status: currentAgent?.status ?? 'unknown' })
        }
        sendJson(res, 200, { live, handles: current === null ? 0 : 1 })
        return
      }
      if (path === `${ROOT}/create` && req.method === 'POST') {
        const body = await readJson(req)
        const created = await createSession(body.name, body.prompt, body.cwd, body.workspace)
        sendJson(res, 200, { ok: true, ...created })
        return
      }
      if (path === `${ROOT}/prompt` && req.method === 'POST') {
        const body = await readJson(req)
        const result = await promptUser(body.sessionId, body.text, body.wait !== false)
        sendJson(res, 200, { ok: true, ...result, view: await sessionView(body.sessionId) })
        return
      }
      if (path === `${ROOT}/session` && req.method === 'GET') {
        const query = new URLSearchParams(raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : '')
        const sessionId = query.get('sessionId') ?? ''
        sendJson(res, 200, { ok: true, ...(await sessionView(sessionId)) })
        return
      }
      if (path === `${ROOT}/tool` && req.method === 'POST') {
        const body = await readJson(req)
        const agent = ctx.agents.get(body.sessionId)
        if (agent === undefined) throw new Error(`session ${body.sessionId} is not live`)
        const controller = new AbortController()
        const result = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: randomUUID(),
            name: body.name,
            arguments: JSON.stringify(body.arguments ?? {}),
          }],
          signal: controller.signal,
          agent,
        })
        const outcome = result.results[0]?.result
        if (outcome === undefined) throw new Error('tool call produced no result')
        const text = outcome.content
          .filter((block) => block !== null && block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
        sendJson(res, 200, { ok: !outcome.isError, isError: outcome.isError === true, text, value: outcome.value ?? null })
        return
      }
      if (path === `${ROOT}/command` && req.method === 'POST') {
        const body = await readJson(req)
        const agent = ctx.agents.get(body.sessionId)
        if (agent === undefined) throw new Error(`session ${body.sessionId} is not live`)
        const result = await ctx.commands.execute(agent, body.line, [], new AbortController().signal)
        if (result === undefined) throw new Error(`command did not resolve: ${body.line}`)
        sendJson(res, 200, {
          ok: result.result.kind === 'success',
          kind: result.result.kind,
          text: result.result.text ?? '',
        })
        return
      }
      if (path === `${ROOT}/resume` && req.method === 'POST') {
        const body = await readJson(req)
        const handle = await ctx.agents.resume({
          resumeSessionId: body.sessionId,
          setup: async (agentCtx) => { await mountDefaultPreset(agentCtx) },
        })
        const view = {
          live: true,
          sessionId: body.sessionId,
          status: handle.agent.status,
          seq: handle.agent.session.seq,
          messages: messagesOf(handle.agent.session),
        }
        await handle.dispose()
        sendJson(res, 200, { ok: true, ...view })
        return
      }
      if (path === `${ROOT}/dispose` && req.method === 'POST') {
        const body = await readJson(req)
        const agent = ctx.agents.get(body.sessionId)
        if (agent === undefined) {
          sendJson(res, 200, { ok: true, disposed: false })
          return
        }
        if (current !== null && current.agent.session.id === body.sessionId) {
          const handle = current
          current = null
          await handle.dispose()
          sendJson(res, 200, { ok: true, disposed: true })
          return
        }
        sendJson(res, 409, { error: 'session is live but not owned by the test driver; restart the host to close it' })
        return
      }
      res.statusCode = 404
      res.end('not found')
    } catch (error) {
      sendJson(res, error?.status ?? 400, { ok: false, error: String(error?.message ?? error) })
    }
  }

  const routeDeps = ['webServer', 'connection']
  try {
    const authentication = typeof ctx.get === 'function' ? ctx.get('connection.authentication') : undefined
    if (authentication !== undefined && authentication !== null) routeDeps.push('connection.authentication')
  } catch {}
  ctx.inject(routeDeps, (hostCtx) => {
    try {
      hostConnection = hostCtx.connection
      const register = () => hostCtx.webServer.register({ kind: 'prefix', path: ROOT, handler })
      if (typeof hostCtx.effect === 'function') hostCtx.effect(register, 'relay-test-driver')
      else register()
      try { process.stdout.write('[relay-test-driver] route registered\n') } catch {}
    } catch (error) {
      try { process.stderr.write(`[relay-test-driver] route failed: ${String(error?.message ?? error)}\n`) } catch {}
      try { ctx.logger?.error?.(`[relay-test-driver] route failed: ${String(error?.message ?? error)}`) } catch {}
    }
  })

  try { process.stdout.write('[relay-test-driver] ready\n') } catch {}
}
