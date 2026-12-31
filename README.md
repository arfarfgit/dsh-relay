# Session relay

A consent-gated **postman** for DeepSeek Harness. One install holds many named
projects; each project has its own coordinator session, its own worker labels,
plan, jobs and notices. The coordinator calls `relay_send(label, message)`; the
plugin delivers one complete job to that label inside the caller's project, waits
for the worker's turn to settle, and wakes the project's coordinator with the
reply. It does not think, plan, rewrite messages, or install itself.

![Session relay settings card](https://cdn.jsdelivr.net/npm/@npmghost/dsh-relay@0.3.0/screenshot.png)

Built and verified on **DSH 0.2.2-rc.3** (the 0.2.2 runtime; cordis 4.1.0) and
**DSH 0.3.0-rc.3** (the stock `app.asar` runtime; cordis 4.2.1). Re-run the
acceptance suite after a runtime upgrade.
Version **0.2.0** adds named projects and migrates a version 1 relay file.
Version **0.2.1** fixes the Settings card's worker-add fields and stale poll
replacement, and moves worker-form errors beside the form.
Version **0.2.2** retains resumed agents for the Host lifetime so a relay-woken
session stays visible in the sidebar after its reply.
Version **0.2.3** adds DSH 0.3.0-rc.x Host connection compatibility.
Version **0.2.4** is the privacy-scrubbed packaging republish of 0.2.3; no
functional changes.
Version **0.3.0** adds mid-flight user speech: while `relay_send` waits on a
worker, a user-authored message to the coordinator ends the wait early, the
coordinator can answer the user, and the job keeps running until its lane reply
still wakes the coordinator.

## DSH runtime compatibility

`0.2.3` uses both Host connection APIs:

- **0.2.2** exposes `connection.requestRejection(req)`.
- **0.3.x** removed that method. `connection.admit(req)` returns either
  `{ rejection }` (401/403) or an admission (the authenticated peer). The route
  fence accepts the admission.
- On `0.3.x` the route fiber injects `connection.authentication` only when that
  service exists; it calls `admit()` internally. On `0.2.2` the service does not
  exist, so the fiber keeps `['webServer', 'connection']` and the route stays
  active on the 0.2.2 runtime.
- `engines.dsh` covers
  `>=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0-0`. The client peers
  (`@deepseek-ai/dsh-client-locale`, `@deepseek-ai/dsh-client-ui-settings`) use
  the same range; the cordis peer is `>=4.1.0 <4.3.0`, which accepts both 4.1.0
  and 4.2.1. An own `engines.dsh` decides the plugin manager's engine check;
  prereleases are included by the runtime's semver check.
- No storage, consent, project, wake, retained-agent, migration or UI behavior
  changed in 0.2.3.

Tools, the consent gate, the settings card, storage, plans and migration are
otherwise the same as 0.2.2.

## Install

From a checkout, install the directory into the target profile:

```sh
dsh plugin --profile <name> add <checkout>
```

The bundle inserts one row, `dsh-relay`. Give it a data directory in the
profile's `cordis.patch.yml`:

```yaml
- id: dsh-relay
  config:
    dataDir: <profile-data-dir>
```

The profile row is a complete config override: restate `dataDir` here. Without
`dataDir` the relay runs, but its projects and plans live only for that process;
the settings section says so and a boot warning says so. Restart the Host after
installation so the Client loads the settings section. The plugin has no runtime
`dependencies` and no build step; the Host/client packages it uses are declared
as peer dependencies.

The test runs used throwaway profiles only; no protected profile was installed
into or edited. Runtime and protected-profile locations are supplied through
environment variables, so no local paths are stored here. A live host writes
its own relay data; the test harness records a data-hash change as a note.

## Settings → Relay

- **Projects** lists every project with its name, short coordinator id, worker
  count and plan state. Selecting a row opens that project.
- **Add project** creates a project by name. **Rename** changes the selected
  project. **Delete project** asks for an inline confirmation that states the
  project's jobs and plan history are removed with it.
- Inside the selected project: its coordinator id, worker rows (label + session
  id; add/remove), its plan card with **Approve / Reject / Stop**, recent jobs
  and notices.
- Nothing in the card sends a message except **Approve**, which wakes the
  project's coordinator. Reject and Stop change that project's plan only. A
  roster edit never runs a session.
- The card polls its own Host route every three seconds while mounted. It has
  no push channel and no cross-tab sync.
- After a **successful** worker add, the label and session fields clear and
  the label field regains focus. On an error they keep their values so the user
  can correct them. Worker add/remove errors appear beside the worker form.
- A poll response that started before or during an action is discarded. This
  keeps the action response authoritative: a new worker row appears immediately
  and is not overwritten by an in-flight poll carrying the older roster.

Deleting a project is refused while a job is in flight. Changing a project's
coordinator is also refused while a job in that project is in flight; removing a
worker is refused while its job is in flight. A project name is free text,
trimmed, 1–80 printable characters, unique case-insensitively.

## Commands

```text
/relay approve    approve the pending plan of the project whose coordinator is this session
/relay reject     reject that project's pending plan; it becomes inert
/relay stop       hard stop that project's pending or active plan
/relay status     print the coordinator's project: name, workers, plan, recent jobs and notices
```

The command resolves the project from the session it is typed in. If that
session is not the coordinator of any project, the command does **not** guess:
it lists the projects that currently have a pending plan and tells the user to
use Settings → Relay or type the command in the coordinator session of the
project they mean.

## Roster file — version 2

`<dataDir>/relay.json`:

```json
{
  "version": 2,
  "projects": [
    {
      "id": "<uuid>",
      "name": "Example project",
      "coordinator": "session-...",
      "workers": [
        { "label": "SITE", "sessionId": "session-..." },
        { "label": "SCRAPER", "sessionId": "session-..." }
      ],
      "plan": {
        "id": "...",
        "state": "inactive | pending | active | done | stopped",
        "steps": ["..."],
        "budget": { "maxDispatches": 20, "maxMinutes": 120, "maxRelayTurns": 40 },
        "startedAt": "...",
        "dispatches": 0,
        "relayTurns": 0
      },
      "jobs": [
        {
          "id": "...",
          "label": "SITE",
          "sessionId": "...",
          "status": "inflight | replied | interrupted",
          "sentAt": "...",
          "repliedAt": "...",
          "planId": null
        }
      ],
      "notices": [
        { "id": "...", "at": "...", "text": "..." }
      ]
    }
  ]
}
```

Bounds: at most 50 projects, 100 workers per project, 200 jobs per project and
20 notices per project; the file is capped at 1 MiB. Writes are atomic
(temporary file + rename). Every read validates every field. A malformed
document is logged and is not overwritten by the boot path.

Rules:

- Labels are normalised to uppercase and must match
  `[A-Z0-9][A-Z0-9_-]{0,31}`. Labels are unique **per project**; two projects
  may both have `SITE`.
- A session can be the coordinator of **at most one** project. Assigning a
  session that already coordinates another project is refused with an error
  naming that project.
- A worker session may appear in more than one project, under the same or
  different labels. There is **one in-flight job per session globally**: if
  project A has a job in flight to session X, project B's dispatch to X is
  refused with an error naming project A. A message from the same project while
  its job is still in flight is not refused: it is queued to the worker's inbox
  as its next turn and no second job is recorded.
- A project has at most one plan, with its own dispatches, relay turns, wall
  time and deadline timer. A project's active plan never unlocks a different
  project's relay-wake turn.
- Jobs carry optional timing fields: `wakeMode` (`live` or `resume`), `wakeAt`,
  `wakeDelayMs`, `wakeMs`, and (for jobs written before 0.2.2) `disposeMs`. They
  separate a coordinator resume cost from a worker release cost. Since 0.2.2 the
  relay retains resumed agents and no longer sets `disposeMs` on new jobs.

### Migration from version 1

A version 1 document (`coordinator` / `workers` / `plan` / `jobs` / `notices` at
the top level) is never rejected. On read it becomes **one** project named
`Default project` with the same coordinator, workers, plan, jobs and notices,
and is written back as version 2. The project gets a new id because version 1
had none. The v1 jobs, including their timestamps and statuses, remain visible.

On boot, every project's `inflight` jobs become `interrupted` and every active
plan becomes `stopped` (reason `host restarted`); pending plans stay pending.
The boot line reports `migrated=1` when a v1 file was converted. This migration
was tested with the saved v1 profile fixture at
`tests/fixtures/relay-v1-2026-12-15.json` (its session ids are generic
placeholders; the migration shape and job records are unchanged).

## Modes

### Step mode (default)

1. The user writes to a project's coordinator.
2. The coordinator calls `relay_send(label, message)`. The caller's session
   resolves the project; the label resolves inside it.
3. The relay wakes that worker (live agent, or resume from disk if closed), waits
   until the worker is idle, and reads its final assistant reply. A worker whose
   agent is already running is not refused: the message is queued to its inbox
   as its next turn and the wait covers the whole agent. When the same project
   already has a job in flight to it, the message is queued to its inbox as an
   extra turn and no second job is recorded.
4. The relay wakes that project's coordinator with a clearly tagged lane reply.
   The coordinator reports; its turn ends. The relay then stays idle.
5. **Nothing is dispatched to anyone until the user speaks again** (or that
   project has an active plan).

**Parallel dispatch.** `relay_send` is concurrency-safe in the harness executor:
several `relay_send` calls made in the same step run concurrently, so one
coordinator can fan out to several lanes at once (for example WRITER, SITE,
SCRAPER and LEGAL in one step). Each call blocks until its own worker settles;
each worker's lane reply wakes the coordinator as its own relay wake. The
one-in-flight-job-per-session rule still applies — two calls to the same label
queue the second message to that worker's inbox instead of starting a second
job. Plan steps may be batched the same way when they do not depend on each
other.

**Mid-flight user speech.** While `relay_send` waits on the worker, it watches
the coordinator's inbox. If the coordinator receives a user-authored message
(the user typed to the coordinator, or steered it), `relay_send` returns early
with a note that the job is still in flight; the coordinator reads and answers
the user, and the job keeps running. When the worker settles, its lane reply
still wakes the coordinator as a relay wake (a withheld result is reported the
same way). A relay-sourced message (a wake, a lane reply, a plan notice) never
ends the wait.

The wake is a complete message and a visible prefix:

```text
[relay: lane reply from SITE @ Example project]
Project: Example project

<first ~4000 characters of the worker's final assistant text>
...

Worker session: <session id> (job <job id>).
```

The source kind stays `dsh-relay` (`form: notice`); the summary names the label
and project, for example `Lane reply from SITE @ Example project`. The worker gets the
coordinator's message unchanged, with source kind `dsh-relay`. The reply is
capped at 4000 characters; the wake always points at the worker session for the
full text.

### Plan mode (autopilot)

1. The coordinator calls `relay_plan_start(steps, budget)` in its project. The
   plan is `pending`.
2. The user approves it with Settings → Relay **Approve** or `/relay approve` in
   that coordinator session. Approval sets it `active` and immediately wakes the
   coordinator with the project name, steps and budget. If the coordinator is
   busy, the wake is queued as its next turn; it is not dropped.
3. While that project's plan is `active`, `relay_send` is allowed from its
   coordinator's relay-wake turn. Another project's plan does not unlock it.
4. The coordinator calls `relay_plan_complete` when all steps are done. The plan
   becomes `done`. Completion is refused while any job **in that project** is
   still `inflight`:
   `cannot complete the plan while a worker is still running; wait for its reply or stop it`.
5. The loop also ends when the coordinator calls `relay_stop`, the user runs
   `/relay stop` or the card **Stop** in that project, a budget is exhausted, or
   the Host restarts.
6. **Report up.** If the coordinator session is also a worker of another project
   (for example a manager project where it is a worker labelled `COORDINATOR`),
   a completed plan wakes that parent project's coordinator with the
   coordinator's final assistant text (read after its turn settles) as a
   `dsh-relay` notice:
   `[relay: coordinator report from <LABEL> @ <parent>]`. A stopped plan does
   not report up.

Budget:

| Key | Default | Meaning |
|---|---:|---|
| `maxDispatches` | 20 | Maximum `relay_send` dispatches for that plan (1–1000). |
| `maxMinutes` | 120 | Maximum wall time from approval (greater than 0, at most 1440). |
| `maxRelayTurns` | 40 | Maximum coordinator relay-wake turns for that plan, including the approval wake (1–1000). |

Each project has its own deadline timer. A rejected or stopped plan is inert;
in-flight workers of that project are not killed, their results are ignored.

### The consent rule

The gate is enforced by `relay_send`, not by asking the model nicely. The caller
session resolves its project, and then the tool reads that coordinator session's
last **turn origin**:

- the last user-authored message (`source.kind: user`) allows dispatch;
- a relay wake (`source.kind: dsh-relay`) refuses dispatch unless **that
  project's** plan is `active`.

The refusal names the project. A relay wake in project A never unlocks project
B. A pending plan does not bypass the gate; only that project's `active` plan
does. Only the project's coordinator session may call `relay_send`,
`relay_plan_start`, `relay_plan_complete` and `relay_stop`. A session that is the
coordinator of no project gets:

```text
this session is not the coordinator of any project
```

## Coordinator tools

The tool signatures are unchanged from v1. The caller coordinator's session
resolves the project:

| Tool | Purpose |
|---|---|
| `relay_send(label, message)` | Dispatch one job to a label in the caller's project and wait for its turn. Concurrency-safe: calls in the same step run concurrently (fan out to several lanes). |
| `relay_status()` | The caller's project: name, coordinator, workers, plan, recent jobs and notices. |
| `relay_plan_start(steps[], budget?)` | Park that project's plan as pending approval. |
| `relay_plan_complete()` | Declare that project's active plan done; refused while a project job is in flight. |
| `relay_stop(reason?)` | Coordinator aborts that project's pending/active plan. |

There is no raw session id parameter anywhere in the tools.

## Host routes and fence

The Host owns `/plugins/dsh-relay/*`:

- `GET /plugins/dsh-relay/state` returns `{ version, projects, storage, loadError? }`.
- `POST /plugins/dsh-relay/action` accepts one `action`:
  `create-project`, `rename-project`, `delete-project`, `set-coordinator`,
  `add-worker`, `remove-worker`, `approve`, `reject`, `stop`.
  Project-scoped actions carry `projectId`. For legacy callers, an omitted
  `projectId` is accepted only when exactly one project exists; with several
  projects it is an error, never a guess.

Every request passes `connection.requestRejection(req)` first. A request without
the browser credential, or with a foreign Origin, gets `401` or `403` before any
state is read or changed. If the connection service cannot answer, the fence is
closed. The Host half imports only Node filesystem/path/crypto and its own
modules; it has no outbound client of any kind and no telemetry. It logs one
boot line plus errors only. The boot line is on standard output:

```text
[dsh-relay] loaded roster: projects=2 names=["Project A","Project B"] storage=file
```

## Worker retention and the measured wake delay

The v1 ordering had `markJobReplied`, then `await handle.dispose()` for a resumed
worker, then `wakeCoordinator`. `handle.dispose()` stops the worker loop, waits
for idle, unwinds its scope and drains/closes the session write handle. That
await was the only plugin step between the early `repliedAt` timestamp and the
coordinator wake; for a resumed large worker it sat on the critical path. The
measured live gap between `repliedAt` and the wake was consistent with it.
0.2.0 moved that release off the critical path.

The 0.2.2 GUI bug showed a second cost of disposing a resumed agent: DSH emits
`session/disposed` when a handle is released, the session controller turns that
into `api-session/removed`, and the workspace sidebar drops the row. The row
only returned when a later dispatch resumed the session again, or after a Host
restart. **0.2.2 therefore does not dispose resumed agents at all.** Resumed
workers and coordinators are retained live for the Host lifetime, so their
sessions stay attached and their sidebar rows remain. There is no worker-release
await on the wake path; the coordinator wake is still queued before the tool
result, and `wakeMode`, `wakeAt`, `wakeDelayMs` and `wakeMs` remain on the job.
`disposeMs` remains in the schema only for jobs written before 0.2.2; new jobs
do not set it. Focused unit tests use handles whose `dispose()` is a spy and
assert the relay never calls it for a resumed worker or coordinator while the
wake is still queued promptly.

**Memory tradeoff:** one live agent is retained per resumed worker or
coordinator session for the Host lifetime. The expected lane count is small
(about 19), so this is accepted. A resumed agent is released when the Host or
plugin shuts down, not after each job.

If the coordinator itself was closed, DSH must resume it before the wake can be
appended. That resume replays the coordinator transcript and is DSH behaviour
outside this plugin; the timing fields distinguish it (`wakeMode: "resume"` and
`wakeMs`). The plugin cannot remove that cost without a different architecture
for closed coordinators, and the README does not claim to.

One in-flight job per session remains enforced globally.

## Restart, interruption and replay

- On boot, every project's `inflight` jobs become `interrupted` with reason
  `host restarted`. They are not re-sent. The project's notices name the job and
  say it was not re-sent.
- Every active plan is stopped on boot with reason `host restarted`. It is not
  resumed. Pending plans remain pending.
- A job that fails while waking or waiting for its worker becomes `interrupted`
  with the error; it is not retried.
- There is no automatic retry and no background sender.

## Known limits (v2)

- One relay install holds up to 50 projects. One coordinator per project; one
  in-flight job per session globally. No nested relays, worker-selection
  heuristics, or cross-machine transport.
- The card accepts pasted session ids; it does not query or render a session
  picker.
- The relay waits for the worker's **final assistant text after the whole agent
  is idle**. It does not stream, summarise, or pick an earlier message.
- A resumed session replays its transcript. Resuming a large worker or a closed
  coordinator costs its context; the recipe is one complete brief, not a
  conversation.
- A resumed worker or coordinator is retained live for the Host lifetime so its
  session row stays in the sidebar. It is not released after each job. The
  expected lane count is small (about 19); each resumed session costs one live
  agent until the Host/plugin shuts down.
- A live worker that is already running is queued, not refused: the message is
  delivered to its inbox via `followup` as its next turn, the job is recorded,
  and the relay waits for the whole agent to go idle (the current turn and the
  queued one). When the worker already has a job in flight in the same project,
  the message is queued to its inbox and no second job is recorded; a job in
  flight in another project is still refused.
- A stop does not cancel in-flight worker turns. Their results are withheld.
- A project cannot be deleted while a job is in flight; a coordinator cannot be
  changed while a project job is in flight; a worker cannot be removed while its
  job is in flight.
- The settings section polls every three seconds while mounted. It has no push
  channel and no cross-tab sync.
- The Host half deliberately contains no outbound network code. The browser half
  uses same-origin `fetch` for the settings routes.
- The v2 and 0.2.x test runs did not install into or edit any protected profile;
  their config hashes were checked. A live host writes its own relay data; see
  the reports.

## Verification

- **0.2.3 report (current):** [`tests/TEST-REPORT-v0.2.3-2026-12-16.md`](tests/TEST-REPORT-v0.2.3-2026-12-16.md)
  — DSH 0.3.0-rc.x compatibility, both-runtime suites, route 401/200 evidence and
  the protected-profile statement.
- 0.2.2 report (historical): [`tests/TEST-REPORT-v0.2.2-2026-12-16.md`](tests/TEST-REPORT-v0.2.2-2026-12-16.md).
- 0.2.1 report (historical): [`tests/TEST-REPORT-v0.2.1-2026-12-16.md`](tests/TEST-REPORT-v0.2.1-2026-12-16.md).
- v2 report (historical): [`tests/TEST-REPORT-v2-2026-12-15.md`](tests/TEST-REPORT-v2-2026-12-15.md).
- v1 report (historical): [`tests/TEST-REPORT-2026-12-15.md`](tests/TEST-REPORT-2026-12-15.md).
- Changelog: [`CHANGELOG.md`](CHANGELOG.md).

```sh
node --test tests/*.test.mjs       # unit tests: store, client registration, relay retention, wake path and timers
node tests/acceptance.mjs          # old 11 tests re-run in a throwaway DSH_HOME
node tests/acceptance-projects.mjs # new multi-project, global busy, isolation and migration tests
node tests/ui-smoke.mjs            # Settings -> Relay browser smoke (Edge)
node tests/ui-resume-smoke.mjs     # resume + job + reply sidebar regression (Edge)
```

Set `RELAY_RUNTIME=0.3.0` to run the same acceptance, project and browser suites
against the stock 0.3.0-rc.x `app.asar` runtime; the default is the 0.2.2-rc.3
runtime. Runtime and protected-profile locations come from environment variables
(`RELAY_022_*`, `RELAY_030_*`, `RELAY_PROFILE_A`, `RELAY_PROFILE_B`,
`RELAY_CREDENTIALS`, `RELAY_REAL_DSH_HOME`); no local paths are stored in the
repository. The acceptance scripts install both the relay and the test-only
driver into the scratch profile, boot the real Web Host, drive dummy `TEST-*`
sessions through the same Host controller the GUI uses, restart the host, and
delete the scratch home. The scratch Host deliberately runs the dummy sessions
with `DSH_PERMISSION_MODE=danger-full-access` so the Windows sandbox ACL
provisioner cannot turn a token write into an approval prompt; every test prompt
still only writes token files under the scratch tree. Protected profiles were not
used for any of this; their config hashes were captured and checked through the
environment-supplied locations. A live host writes its own relay data while
running, so the harness records a relay-data hash change as a note rather than a
failure. Local test evidence under `tests/evidence/` is not shipped in the
package or repository; it is generated by the suites and ignored by git.
