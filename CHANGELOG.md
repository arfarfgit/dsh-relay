# Changelog

## 0.4.0 — 2026-12-31

- Parallel dispatch: `relay_send` is now concurrency-safe in the harness
  executor (`isConcurrencySafe: () => true`), so several `relay_send` calls
  made in the same step run concurrently. One coordinator can fan out to
  several lanes at once (WRITER, SITE, SCRAPER, LEGAL, ...). Each call waits
  for its own worker; each lane reply wakes the coordinator as its own relay
  wake. The plan-approved text and plan progress text now say independent
  steps can be dispatched together.
- The one-in-flight-job-per-session rule is unchanged: a second call to the
  same label queues the message to that worker's inbox (0.3.2 behaviour).
- New unit test in `tests/relay.test.mjs` (two workers started before either
  finished, two replied jobs, two wakes). README updated.

## 0.3.2 — 2026-12-31

- A busy worker is no longer refused: the relay message is itself a wake-up
  signal. When the worker's agent is already running, `relay_send` queues the
  message to its inbox via `followup` (its next turn) and still waits for the
  whole agent to go idle before reading the reply and waking the coordinator.
- When the same project already has a job in flight to that worker, the message
  is queued to the worker's inbox as its next turn and no second job is
  recorded; the in-flight job's lane reply wake still arrives when the worker
  settles. A job in flight in another project is still refused (one in-flight
  job per session globally).
- README and the `relay_send` tool description updated. New unit tests in
  `tests/relay.test.mjs`; the acceptance T4 expectation now checks the queued
  result.

## 0.3.1 — 2026-12-29

- Report a finished plan up the hierarchy: when the coordinator that calls
  `relay_plan_complete` is itself a worker of another project (a manager project),
  the relay now wakes that parent project's coordinator with the coordinator's
  final assistant text once its turn settles, as a `dsh-relay` notice
  (`[relay: coordinator report from <LABEL> @ <parent>]`). Previously the
  parent's job closed when the coordinator's first turn ended (plan parked for
  approval), so plan completion never reached the manager.
- New unit test in `tests/relay.test.mjs`.

## 0.3.0 — 2026-12-20

- Mid-flight user speech: while `relay_send` waits for its worker, the relay
  watches the coordinator's inbox. When the coordinator receives a user-authored
  message (typed or steered by the user), `relay_send` returns early with a note
  that the job is still in flight, so the coordinator can read and answer it.
  The job keeps running; when the worker settles its lane reply (or a withheld
  notice) still wakes the coordinator as a relay wake.
- A relay-sourced message (wake, lane reply, plan notice) never ends the wait.
- `relay_send` tool description mentions the early return.
- README: mid-flight user speech documented under Step mode.
- Installed in a live profile via host restart and confirmed working in use.

## 0.2.4 — 2026-12-17

Privacy-scrubbed packaging republish of 0.2.3. No functional changes.

- Version bump only: after the whole-package unpublish, npm retained the 0.2.3
  version tombstone and rejected a republish of 0.2.3. 0.2.4 is the same clean
  source with the version changed.
- The privacy scrub removed public project names, profile names, local paths and
  real session ids from the repository. Test evidence is excluded from the npm
  package; the screenshot is included.
- The 0.2.3 verification report remains the code/test record.

## 0.2.3 — 2026-12-16

DSH 0.3.0-rc.x Host compatibility. No tool, consent, project, wake, retained-agent,
migration, storage or UI behavior changed.

- Route fence accepts both connection API generations:
  - DSH 0.2.2: `connection.requestRejection(req)`.
  - DSH 0.3.x: `connection.admit(req)`; a `{ rejection }` answer is returned as the
    401/403 fence, while an admission lets the request through.
- The route injects `connection.authentication` only when `ctx.get('connection.authentication')`
  exists. DSH 0.3.x needs that declaration because `admit()` reads it; DSH 0.2.2 has
  no such service, so the route still runs on the 0.2.2 runtime.
- `engines.dsh` and the `@deepseek-ai/dsh-client-*` peers now cover
  `>=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0-0`. The cordis peer is
  `>=4.1.0 <4.3.0`, accepting 4.1.0 and 4.2.1.
- Test harness can run the same unit, acceptance, project and browser suites on
  either runtime via `RELAY_RUNTIME=0.2.2|0.3.0`. Protected-profile config hashes
  are checked; live relay-data changes are recorded as notes.
- The test driver mirrors the same connection fence and conditional inject so it
  works on 0.3.0 scratch profiles.
- Added `CHANGELOG.md` to the package files.
- Verified on DSH 0.2.2-rc.3 (cordis 4.1.0) and DSH 0.3.0-rc.3 (cordis 4.2.1):
  route 401 unauthenticated / 200 authenticated, Settings card loads, old 11
  acceptance, project acceptance, both browser smoke tests and unit tests pass.
- Release packaging: added the Session relay screenshot to the README and npm
  package, added GitHub repository/bugs/homepage metadata, and anonymized the
  saved v1 profile fixture's session ids to generic placeholders (structure and
  job records unchanged; the migration tests were re-run). The only visible
  coordinator id in the supplied screenshot was replaced with a generic
  placeholder.

## 0.2.2 — 2026-12-16

- Resumed workers and coordinators are retained for the Host lifetime instead of
  being disposed after a job. This stops `session/disposed` -> `api-session/removed`
  and keeps the session row in the sidebar after a reply.
- Memory tradeoff documented: one live agent per resumed session (~19 lanes).
- The 0.2.0 wake ordering is preserved; new jobs do not set `disposeMs`.

## 0.2.1 — 2026-12-16

- Successful worker add clears the label and session inputs and refocuses the label.
  Failed adds keep the values.
- Stale settings-card poll responses are discarded, so a new worker row cannot be
  overwritten by an in-flight poll.
- Worker add/remove errors now appear beside the worker form.

## 0.2.0 — 2026-12-15

- Named projects in one install: each has its own coordinator, workers, plan, jobs
  and notices. Tools keep their signatures and resolve the caller's project.
- Version 1 relay files migrate losslessly to one `Default project` and are written
  back as version 2.
- Per-project consent, plans and timers; one in-flight job per session globally.
- Settings card project list, project-scoped controls and project deletion.
- Resumed-agent release moved off the wake critical path.
