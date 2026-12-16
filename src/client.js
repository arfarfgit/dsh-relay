/**
 * Session relay, browser half (v2).
 *
 * One Settings section with a project list and the selected project's roster,
 * plan, jobs and notices. Only Approve wakes a coordinator; roster and project
 * edits never send a message. Every action carries the selected project id.
 */
window.__ModuleLoader__.load({
  id: '@npmghost/dsh-relay',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement

    const NS = 'relay'
    const STATE_ROUTE = '/plugins/dsh-relay/state'
    const ACTION_ROUTE = '/plugins/dsh-relay/action'

    const T = {
      nav: 'Relay',
      title: 'Session relay',
      description: 'The postman between a project coordinator and its named worker sessions. A roster change never runs a session; only Approve starts a plan.',
      loading: 'Loading relay…',
      unreachable: 'The relay route is unreachable.',
      projects: 'Projects',
      noProjects: 'No projects yet. Add a project to begin.',
      addProject: 'Add project',
      projectNameHint: 'Project name',
      projectDetails: 'Project details',
      projectName: 'Project name',
      rename: 'Rename',
      deleteProject: 'Delete project',
      deleteConfirm: 'Delete project "{name}" and all its jobs and plan history? This cannot be undone.',
      deleteConfirmButton: 'Delete project and history',
      cancel: 'Cancel',
      coordinator: 'Coordinator',
      noCoordinator: 'No coordinator is set.',
      setCoordinator: 'Set coordinator',
      coordinatorHint: 'Paste the coordinator session id.',
      workers: 'Workers',
      noWorkers: 'No workers yet.',
      workerCount: '{count} workers',
      labelHint: 'Label (for example SITE)',
      sessionHint: 'Paste a session id',
      add: 'Add',
      remove: 'Remove',
      plan: 'Plan',
      planState: 'State',
      planSteps: 'Steps',
      planBudget: 'Budget',
      planProgress: 'Dispatches: {dispatches} · Relay wakes: {turns}',
      planStarted: 'Started',
      planReason: 'Reason',
      noPlan: 'No plan is pending or active.',
      approve: 'Approve',
      reject: 'Reject',
      stop: 'Stop',
      pendingHelp: 'Pending user approval. Approve wakes the coordinator and lets it dispatch from relay-wake turns.',
      activeHelp: 'Active. relay_send is allowed on relay-wake turns until the plan completes, stops, or exhausts its budget.',
      jobs: 'Recent jobs',
      noJobs: 'No jobs yet.',
      notices: 'Notices',
      noNotices: 'No notices.',
      storage: 'Store: {storage}',
      memoryOnly: 'Memory only: no dataDir is configured; the roster will not survive a restart.',
      saved: 'Saved.',
      busy: 'Working…',
      error: 'Error: {message}',
    }

    const styles = {
      section: {
        width: '100%',
        maxWidth: '760px',
        color: 'var(--dsw-alias-label-primary, inherit)',
        display: 'flex',
        flexDirection: 'column',
        gap: '14px',
      },
      heading: { margin: 0, fontSize: '20px', lineHeight: '28px', fontWeight: 600 },
      intro: { margin: 0, color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '13px', lineHeight: '20px' },
      card: {
        border: '0.5px solid var(--dsw-alias-border-l3, #555)',
        borderRadius: '8px',
        padding: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      },
      cardTitle: { margin: 0, fontSize: '14px', lineHeight: '20px', fontWeight: 600 },
      muted: { color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px', lineHeight: '18px' },
      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      input: {
        flex: '1 1 200px',
        minWidth: '160px',
        font: 'inherit',
        fontSize: '13px',
        color: 'inherit',
        background: 'transparent',
        border: '0.5px solid var(--dsw-alias-border-l3, #555)',
        borderRadius: '6px',
        padding: '6px 8px',
      },
      button: {
        font: 'inherit',
        fontSize: '13px',
        color: 'inherit',
        background: 'transparent',
        border: '0.5px solid var(--dsw-alias-border-l3, #555)',
        borderRadius: '6px',
        padding: '6px 10px',
        cursor: 'pointer',
      },
      primaryButton: {
        font: 'inherit',
        fontSize: '13px',
        color: '#ffffff',
        background: '#2f6feb',
        border: '0.5px solid #2f6feb',
        borderRadius: '6px',
        padding: '6px 10px',
        cursor: 'pointer',
      },
      dangerButton: {
        font: 'inherit',
        fontSize: '13px',
        color: '#ff6b6b',
        background: 'transparent',
        border: '0.5px solid #ff6b6b',
        borderRadius: '6px',
        padding: '6px 10px',
        cursor: 'pointer',
      },
      projectRow: {
        font: 'inherit',
        textAlign: 'left',
        width: '100%',
        color: 'inherit',
        background: 'transparent',
        border: '0.5px solid var(--dsw-alias-border-l3, #555)',
        borderRadius: '6px',
        padding: '8px 10px',
        cursor: 'pointer',
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
      },
      projectRowSelected: {
        background: 'var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08))',
        borderColor: 'var(--dsw-alias-brand-primary, #2f6feb)',
      },
      worker: {
        display: 'flex',
        gap: '8px',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        padding: '6px 0',
        borderTop: '0.5px solid var(--dsw-alias-border-l3, #555)',
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '12px', wordBreak: 'break-all' },
      job: {
        display: 'flex',
        gap: '8px',
        alignItems: 'baseline',
        flexWrap: 'wrap',
        padding: '4px 0',
        borderTop: '0.5px solid var(--dsw-alias-border-l3, #555)',
      },
      status: { minHeight: '20px', fontSize: '12px', lineHeight: '18px' },
      error: { color: 'var(--dsw-alias-state-error-primary, #e5484d)' },
    }

    function shortId(value) {
      return typeof value === 'string' && value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-6)}` : String(value ?? '')
    }

    function planStateLabel(state) {
      return String(state ?? 'inactive')
    }

    function RelaySettings({ t }) {
      const [snapshot, setSnapshot] = React.useState({ status: 'loading', data: null, error: '' })
      const [selectedId, setSelectedId] = React.useState('')
      const [newProjectName, setNewProjectName] = React.useState('')
      const [renameName, setRenameName] = React.useState('')
      const [coordinator, setCoordinator] = React.useState('')
      const [label, setLabel] = React.useState('')
      const [workerSession, setWorkerSession] = React.useState('')
      const [confirmDelete, setConfirmDelete] = React.useState(false)
      const [busy, setBusy] = React.useState('')
      const [message, setMessage] = React.useState('')
      const [messageIsError, setMessageIsError] = React.useState(false)
      const [messageContext, setMessageContext] = React.useState('general')
      const mounted = React.useRef(true)
      const actionVersion = React.useRef(0)
      const readSeq = React.useRef(0)
      const labelInputRef = React.useRef(null)

      const read = React.useCallback(async () => {
        const readId = ++readSeq.current
        const version = actionVersion.current
        try {
          const response = await fetch(STATE_ROUTE, { headers: { accept: 'application/json' }, cache: 'no-store' })
          const payload = await response.json().catch(() => null)
          if (!response.ok) throw new Error(payload?.error ?? `relay route answered ${response.status}`)
          if (!mounted.current || readId !== readSeq.current || version !== actionVersion.current) return
          setSnapshot({ status: 'ready', data: payload, error: '' })
        } catch (error) {
          if (!mounted.current || readId !== readSeq.current || version !== actionVersion.current) return
          setSnapshot((current) => ({
            ...current,
            status: current.data === null ? 'unreachable' : current.status,
            error: String(error?.message ?? error),
          }))
        }
      }, [])

      React.useEffect(() => {
        mounted.current = true
        void read()
        const timer = setInterval(() => { void read() }, 3000)
        return () => {
          mounted.current = false
          clearInterval(timer)
        }
      }, [read])

      const projects = Array.isArray(snapshot.data?.projects) ? snapshot.data.projects : []

      React.useEffect(() => {
        if (projects.length === 0) {
          if (selectedId !== '') setSelectedId('')
          return
        }
        if (!projects.some((project) => project.id === selectedId)) setSelectedId(projects[0].id)
      }, [snapshot.data, selectedId])

      const selected = projects.find((project) => project.id === selectedId) ?? projects[0] ?? null

      React.useEffect(() => {
        const current = snapshot.data?.projects?.find((project) => project.id === selectedId)
        setRenameName(current?.name ?? '')
        setCoordinator(current?.coordinator ?? '')
        setConfirmDelete(false)
      }, [selectedId])

      const act = React.useCallback(async (body, after) => {
        if (busy !== '') return
        // Any poll that started before or during this action is stale once the
        // action response arrives. Increment at start and again on success.
        actionVersion.current += 1
        setBusy(body.action)
        setMessage('')
        setMessageIsError(false)
        setMessageContext(body.action === 'add-worker' || body.action === 'remove-worker' ? 'worker' : 'general')
        try {
          const response = await fetch(ACTION_ROUTE, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify(body),
            cache: 'no-store',
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok) throw new Error(payload?.error ?? `relay route answered ${response.status}`)
          if (mounted.current) {
            actionVersion.current += 1
            setSnapshot({ status: 'ready', data: payload, error: '' })
            setMessage(t('saved'))
            if (typeof after === 'function') after(payload)
          }
        } catch (error) {
          if (mounted.current) {
            setMessage(String(error?.message ?? error))
            setMessageIsError(true)
          }
        } finally {
          if (mounted.current) setBusy('')
        }
      }, [busy, t])

      const plan = selected?.plan ?? null
      const workers = Array.isArray(selected?.workers) ? selected.workers : []
      const jobs = Array.isArray(selected?.jobs) ? selected.jobs.slice(-10).reverse() : []
      const notices = Array.isArray(selected?.notices) ? selected.notices.slice(-5).reverse() : []
      const planPending = plan?.state === 'pending'
      const planActive = plan?.state === 'active'
      const storage = snapshot.data?.storage ?? 'unknown'

      return h('div', { style: styles.section },
        h('h2', { style: styles.heading }, t('title')),
        h('p', { style: styles.intro }, t('description')),

        snapshot.status === 'loading' && h('p', { style: styles.muted }, t('loading')),
        snapshot.status === 'unreachable' && h('p', { style: { ...styles.muted, ...styles.error } }, `${t('unreachable')} ${snapshot.error}`),

        snapshot.data !== null && h('div', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('projects')),
          h('div', { style: styles.row },
            h('input', {
              style: styles.input,
              value: newProjectName,
              placeholder: t('projectNameHint'),
              'aria-label': t('projectNameHint'),
              onChange: (event) => { setNewProjectName(event.target.value) },
            }),
            h('button', {
              type: 'button',
              style: styles.primaryButton,
              disabled: busy !== '' || newProjectName.trim() === '',
              onClick: () => {
                const name = newProjectName.trim()
                void act({ action: 'create-project', name }, (payload) => {
                  const created = payload?.projects?.find((project) => project.name === name)
                  if (created !== undefined) setSelectedId(created.id)
                  setNewProjectName('')
                })
              },
            }, t('addProject')),
          ),
          projects.length === 0
            ? h('div', { style: styles.muted }, t('noProjects'))
            : projects.map((project) => h('button', {
              key: project.id,
              type: 'button',
              'data-relay-project': project.id,
              style: { ...styles.projectRow, ...(project.id === selected?.id ? styles.projectRowSelected : {}) },
              onClick: () => { setSelectedId(project.id) },
            },
            h('span', { style: { fontWeight: 600, fontSize: '13px' } }, project.name),
            h('span', { style: styles.muted },
              `${project.coordinator === null ? t('noCoordinator') : shortId(project.coordinator)} · `
              + `${t('workerCount', { count: project.workers.length })} · ${planStateLabel(project.plan.state)}`),
            )),
          h('div', { style: styles.muted },
            `${t('storage', { storage })}${storage === 'memory' ? ` — ${t('memoryOnly')}` : ''}`),
        ),

        selected !== null && h('div', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('projectDetails')),
          h('div', { style: { fontSize: '15px', fontWeight: 600 } }, selected.name),
          h('div', { style: styles.row },
            h('input', {
              style: styles.input,
              value: renameName,
              placeholder: t('projectName'),
              'aria-label': t('projectName'),
              onChange: (event) => { setRenameName(event.target.value) },
            }),
            h('button', {
              type: 'button',
              style: styles.button,
              disabled: busy !== '' || renameName.trim() === '' || renameName.trim() === selected.name,
              onClick: () => { void act({ action: 'rename-project', projectId: selected.id, name: renameName.trim() }) },
            }, t('rename')),
          ),
          !confirmDelete
            ? h('button', {
              type: 'button',
              style: styles.dangerButton,
              disabled: busy !== '',
              onClick: () => { setConfirmDelete(true) },
            }, t('deleteProject'))
            : h('div', { style: { ...styles.card, borderColor: 'var(--dsw-alias-state-error-primary, #e5484d)' } },
              h('div', { style: { fontSize: '13px', lineHeight: '20px' } }, t('deleteConfirm', { name: selected.name })),
              h('div', { style: styles.row },
                h('button', {
                  type: 'button',
                  style: styles.dangerButton,
                  disabled: busy !== '',
                  onClick: () => {
                    void act({ action: 'delete-project', projectId: selected.id }, () => {
                      setConfirmDelete(false)
                      setSelectedId('')
                    })
                  },
                }, t('deleteConfirmButton')),
                h('button', {
                  type: 'button',
                  style: styles.button,
                  disabled: busy !== '',
                  onClick: () => { setConfirmDelete(false) },
                }, t('cancel')),
              ),
            ),

          h('div', { style: styles.muted }, `${t('coordinator')}: `,
            selected.coordinator === null
              ? t('noCoordinator')
              : h('span', { style: styles.mono, title: selected.coordinator }, selected.coordinator)),
          h('div', { style: styles.row },
            h('input', {
              style: styles.input,
              value: coordinator,
              placeholder: t('coordinatorHint'),
              'aria-label': t('coordinatorHint'),
              onChange: (event) => { setCoordinator(event.target.value) },
            }),
            h('button', {
              type: 'button',
              style: styles.button,
              disabled: busy !== '' || coordinator.trim() === '',
              onClick: () => { void act({ action: 'set-coordinator', projectId: selected.id, sessionId: coordinator.trim() }) },
            }, t('setCoordinator')),
          ),

          h('div', { 'data-relay-worker-section': '' },
            h('h4', { style: { ...styles.cardTitle, marginTop: '4px' } }, t('workers')),
            workers.length === 0
              ? h('div', { style: styles.muted }, t('noWorkers'))
              : workers.map((worker) => h('div', { key: worker.label, style: styles.worker },
                h('div', null,
                  h('div', { style: { fontWeight: 600, fontSize: '13px' } }, worker.label),
                  h('div', { style: styles.mono, title: worker.sessionId }, worker.sessionId),
                ),
                h('button', {
                  type: 'button',
                  style: styles.button,
                  disabled: busy !== '',
                  onClick: () => { void act({ action: 'remove-worker', projectId: selected.id, label: worker.label }) },
                }, t('remove')),
              )),
            h('div', { style: styles.row },
              h('input', {
                ref: labelInputRef,
                style: styles.input,
                value: label,
                placeholder: t('labelHint'),
                'aria-label': t('labelHint'),
                onChange: (event) => { setLabel(event.target.value) },
              }),
              h('input', {
                style: styles.input,
                value: workerSession,
                placeholder: t('sessionHint'),
                'aria-label': t('sessionHint'),
                onChange: (event) => { setWorkerSession(event.target.value) },
              }),
              h('button', {
                type: 'button',
                style: styles.button,
                disabled: busy !== '' || label.trim() === '' || workerSession.trim() === '',
                onClick: () => {
                  void act({ action: 'add-worker', projectId: selected.id, label: label.trim(), sessionId: workerSession.trim() }, () => {
                    setLabel('')
                    setWorkerSession('')
                    labelInputRef.current?.focus()
                  })
                },
              }, t('add')),
            ),
            messageIsError && messageContext === 'worker' && h('div', {
              role: 'alert',
              'data-relay-worker-error': '',
              style: { ...styles.status, ...styles.error },
            }, t('error', { message })),
          ),
        ),

        selected !== null && h('div', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('plan')),
          plan === null || plan.state === 'inactive'
            ? h('div', { style: styles.muted }, t('noPlan'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h('div', { style: { fontSize: '13px' } }, `${t('planState')}: `, h('strong', null, planStateLabel(plan.state))),
              plan.steps.length > 0 && h('div', null,
                h('div', { style: styles.muted }, t('planSteps')),
                h('ol', { style: { margin: '4px 0 0', paddingLeft: '20px', fontSize: '13px', lineHeight: '20px' } },
                  plan.steps.map((step, index) => h('li', { key: `${index}-${step.slice(0, 24)}` }, step))),
              ),
              h('div', { style: styles.muted },
                `${t('planBudget')}: maxDispatches=${plan.budget.maxDispatches}, maxMinutes=${plan.budget.maxMinutes}, maxRelayTurns=${plan.budget.maxRelayTurns}`),
              h('div', { style: styles.muted },
                t('planProgress', { dispatches: plan.dispatches, turns: plan.relayTurns })),
              plan.startedAt !== null && h('div', { style: styles.muted }, `${t('planStarted')}: ${plan.startedAt}`),
              plan.reason !== undefined && h('div', { style: styles.muted }, `${t('planReason')}: ${plan.reason}`),
              planPending && h('div', { style: styles.muted }, t('pendingHelp')),
              planActive && h('div', { style: styles.muted }, t('activeHelp')),
              (planPending || planActive) && h('div', { style: styles.row },
                planPending && h('button', {
                  type: 'button',
                  style: styles.primaryButton,
                  disabled: busy !== '',
                  onClick: () => { void act({ action: 'approve', projectId: selected.id }) },
                }, t('approve')),
                planPending && h('button', {
                  type: 'button',
                  style: styles.button,
                  disabled: busy !== '',
                  onClick: () => { void act({ action: 'reject', projectId: selected.id }) },
                }, t('reject')),
                planActive && h('button', {
                  type: 'button',
                  style: styles.button,
                  disabled: busy !== '',
                  onClick: () => { void act({ action: 'stop', projectId: selected.id }) },
                }, t('stop')),
              ),
            ),
        ),

        selected !== null && h('div', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('jobs')),
          jobs.length === 0
            ? h('div', { style: styles.muted }, t('noJobs'))
            : jobs.map((job) => h('div', { key: job.id, style: styles.job },
              h('strong', { style: { fontSize: '13px' } }, job.label),
              h('span', { style: styles.muted }, job.status),
              h('span', { style: styles.muted }, job.sentAt ?? ''),
              job.repliedAt !== null && job.repliedAt !== undefined && h('span', { style: styles.muted }, `→ ${job.repliedAt}`),
            )),
        ),

        selected !== null && notices.length > 0 && h('div', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t('notices')),
          notices.map((notice) => h('div', { key: notice.id, style: { fontSize: '12px', lineHeight: '18px' } },
            h('span', { style: styles.muted }, `${notice.at}: `), notice.text)),
        ),

        message !== '' && !(messageIsError && messageContext === 'worker') && h('div', {
          style: { ...styles.status, ...(messageIsError ? styles.error : {}) },
          role: messageIsError ? 'alert' : 'status',
        }, messageIsError ? t('error', { message }) : message),
        busy !== '' && h('div', { style: styles.muted, role: 'status' }, t('busy')),
      )
    }

    exports.inject = ['slots', 'locale']

    exports.apply = function apply(ctx) {
      try {
        const t = (key, values) => {
          const raw = (() => {
            try {
              const value = ctx.locale.bind(NS)(key)
              return typeof value === 'string' && value !== '' ? value : T[key] ?? key
            } catch {
              return T[key] ?? key
            }
          })()
          if (values === undefined) return raw
          return String(raw).replace(/\{(\w+)\}/g, (match, name) => (values[name] === undefined ? match : String(values[name])))
        }
        ctx.effect(() => ctx.locale.register(NS, { en: T }), 'dsh-relay: locale')
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'relay',
          order: 30,
          label: () => t('nav'),
          locale: NS,
        }, RelaySettings))
      } catch (error) {
        try { console.error('[dsh-relay] settings section failed to register', error) } catch {}
      }
    }

    exports.__internals = { T, NS, STATE_ROUTE, ACTION_ROUTE }
    return module.exports
  },
})
