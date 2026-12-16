# Session relay v2 — acceptance report

**Date:** 2026-12-15 (Europe/Berlin)
**Version:** `@npmghost/dsh-relay` **0.2.0**
**Runtime under test:** `@deepseek-ai/dsh-profile B-runtime` **0.2.2-rc.3**
**Node:** v24.22.1
**Result:** old **11 / 11** acceptance tests PASS (65 checks) and new **V2-1 … V2-11** PASS
**Evidence:**
- `<checkout>\local evidence (removed)` — old 11 re-run
- `<checkout>\local evidence (removed)` — new project tests
- `<checkout>\local evidence (removed)`, `ui-settings-relay-p2.png`,
  `ui-smoke.json` — Settings card smoke (V2-10)

The earlier v1 report remains historical at `tests\TEST-REPORT-2026-12-15.md`.

## What was run

1. `node tests/acceptance.mjs --keep-on-failure` — the old 11 tests, adapted so their single
   roster is a version 2 project named `TEST`.
2. `node tests/acceptance-projects.mjs --keep-on-failure` — the new multi-project tests.
3. `node tests/ui-smoke.mjs` — the browser test for **Settings → Relay**.
4. `node --test tests/*.test.mjs` — unit tests.

Both acceptance scripts created their own throwaway `DSH_HOME` under the project, made a
`probe` profile from the shipped Web template, copied `.credentials.yaml` into that scratch
home, configured `deepseek-account` / `deepseek-flash`, and installed only two bundles into
the scratch profile: `@npmghost/dsh-relay` and the disposable `@local/relay-test-driver`
from `tests/driver`. The host was the shipped `dsh-profile B-host` CLI on an ephemeral port
with `--no-open`. All sessions were `TEST-*` dummy sessions created through
`ctx.sessionController` (the same Host controller the GUI uses). Their only work was writing
token files under the scratch tree. No real brief, real project, Project A session, Project B
session, or Profile A session was used.

The scratch hosts ran the dummy sessions with `DSH_PERMISSION_MODE=danger-full-access` so the
Windows sandbox ACL provisioner could not turn a token write into an approval prompt. This
is a test-only setting on the throwaway host; it is not the configured configured mode and does
not change relay transport or the consent gate.

## Old 11 tests — all PASS

Evidence: `local evidence (removed)` (`evidence.json`, `console.log`, host logs,
`relay.json`, token files). The single project was named `TEST`; its boot line was
`[dsh-relay] loaded roster: projects=1 names=["TEST"] storage=file`.

| # | Test | Result | Key evidence |
|---|---|---|---|
| 1 | Roster persists across a host restart; data dir has the JSON; boot log shows it loaded | PASS | v2 `relay.json` 5,093 bytes; one project; 8 jobs restored; boot line names `TEST` |
| 2 | Step mode: worker writes token, coordinator is woken and reports | PASS | `TOKEN-20261215224447-A`; report `TEST-LANE-A replied: "TOKEN-20261215224447-A done."` |
| 3 | Consent gate: relay-wake dispatch refused; user message unlocks | PASS | gate error names project `TEST`; jobs stayed 1; unlocked job made 2 |
| 4 | One job per worker | PASS | `worker TEST-LANE-B already has a job in flight`; first job completed |
| 5 | Plan mode, stop command, completion guard | PASS | plan `9eee34cc…` done with 2 dispatches, 3 relay turns; plan `1c7f4481…` stopped at 1 dispatch; guard `b28fb99f…` refused completion while job inflight, then completed after reply |
| 6 | Message identity after wakes | PASS | seven sessions resumed; every message had an `id`; coordinator seqs 89/92/176 |
| 7 | GUI-created closed session resumed | PASS | TEST-GUI wrote `token-gui.txt`, kept history, relay disposed its handle |
| 8 | Live session followup | PASS | TEST-LIVE stayed live and received its job |
| 9 | Auth fence | PASS | unauthenticated state GET → 401; authenticated → 200 |
| 10 | No outbound network API in Host half | PASS | zero hits in `src/index.js`, `src/store.js`, `src/relay.js` |
| 11 | Restart mid-flight | PASS | job `be375ad6…` became `interrupted`; boot line names it; notice says not re-sent; 10/10/10 jobs |

The old tests now run with the v2 project-scoped tools. The `TEST` project's coordinator
resolved by `callerAgent.session.id`; no tool signature changed.

## New project tests — all PASS

### V2-1 — Two projects persist across a restart

P1 and P2 were created through the settings route (`create-project`), each with its own
coordinator and workers `SITE` and `SHARED`. After a host restart:

- `projects=2 names=["P1","P2"]`;
- both coordinators and both worker lists were intact;
- P1 kept its 3 jobs and stopped plan; P2 kept its 2 jobs and pending plan.

Evidence: `projects-20261215224822`, checks under `V2-1`.

### V2-2 — Project-scoped label resolution

P1 and P2 both had a label `SITE`, pointing at different sessions. P1's coordinator
dispatched `SITE` and wrote `scratch/p1-site.txt` with `TOKEN-20261215224822-P1-SITE`;
P2's coordinator dispatched its own `SITE` and wrote `scratch/p2-site.txt` with
`TOKEN-20261215224822-P2-SITE`. P1's SITE session saw only the P1 job and P2's SITE
session saw only the P2 job.

### V2-3 — A non-coordinator cannot dispatch

A live `TEST-OUTSIDER` session forced `relay_send` and received:

```text
Error: this session is not the coordinator of any project
```

No job was created in P1 or P2.

### V2-4 — One coordinator per session

Setting P1's coordinator session as P2's coordinator failed with:

```text
session session-placeholder is already the coordinator of project "P1"
```

P2 kept its own coordinator.

### V2-5 — One in-flight job per session globally

P1 and P2 both had the same `SHARED` session under a `SHARED` label. P1's job was observed
`inflight`; P2's dispatch to the same session then failed with:

```text
Error: worker SHARED is busy: session session-placeholder has a job in flight in project "P1"
```

The refused P2 call created no P2 job. P1's job completed and wrote `scratch/shared-p1.txt`.

### V2-6 — Plan isolation

P2 parked a plan as pending. P1 parked a plan and approved it while P1's coordinator was
busy, so P1's plan became active. P2 then ran a job from a user turn and got its own relay
wake. On that P2 wake turn, forcing `relay_send` was still refused:

```text
Error: consent gate: Step mode refuses relay_send from a relay-wake turn in project "P2".
```

P2's plan was still pending; P1's active plan did not unlock it. `/relay stop` in P1's
coordinator stopped P1's plan; P2's plan remained pending.

Each project's deadline timer is separately covered by the unit test
`each project has its own wall-time deadline timer`: two live coordinators, P1 with a
0.01-minute budget and P2 with a 10-minute budget; after the short timer fires P1 is
`stopped` with `budget: max wall time` and P2 is still `active`.

### V2-7 — Real v1 profile file migration

The actual saved v1 file `tests/fixtures/relay-v1-2026-12-15.json` was copied into the
scratch data dir and loaded. It was not rejected. It became one project named
`Default project` with:

- coordinator `session-placeholder-coordinator`;
- the one `BUILDER` worker `session-placeholder-worker`;
- both v1 jobs, with their original ids, statuses and timestamps;
- the v1 plan and notices.

The boot line was:

```text
[dsh-relay] loaded roster: projects=1 names=["Default project"] storage=file migrated=1
```

The file on disk was rewritten as version 2 with both jobs. Evidence:
`projects-20261215224822/migrated-relay-v2.json`.

The unit test `the real v1 profile file migrates losslessly to one Default project` also
checks the same fixture directly.

### V2-8 — Consent gate stays per coordinator session

After P1 and P2 each had a relay wake, forcing `relay_send` from P1 was refused with the
P1 project name and from P2 with the P2 project name. Sending a user message to P1 unlocked
P1's next dispatch; P2's relay-wake turn was still refused. The refusal count created no
jobs; P1's unlocked dispatch created exactly one.

### V2-9 — Wake carries label and project

The P1 wake was:

```text
[relay: lane reply from SITE @ P1]
Project: P1

TOKEN-20261215224822-P1-SITE done.

Worker session: … (job …).
```

Its source was `{ kind: 'dsh-relay', form: 'notice', summary: 'Lane reply from SITE @ P1' }`.
The P2 wake used `@ P2`, `Project: P2` and summary `Lane reply from SITE @ P2`.

### V2-10 — Settings card shows both projects and scopes controls

Browser smoke in Edge headless against a throwaway home seeded with two v2 projects, each
with a pending plan. The card showed **UI Project 1** and **UI Project 2**. Selecting
UI Project 1 showed its steps and **Approve / Reject**. Clicking **Reject** changed only
UI Project 1's plan (`pending -> inactive`, reason `rejected`); the host state showed
UI Project 2's plan still `pending`. Selecting UI Project 2 then showed its own worker and
its own `Other project step` with its own Approve/Reject controls. No relay-related console
errors were recorded. Evidence: `ui-settings-relay.png`, `ui-settings-relay-p2.png`,
`ui-smoke.json`.

### V2-11 — Profile A untouched; scratch removed

Both v2 runs recorded the Profile A's `package.json` and `cordis.patch.yml` before and
after; the hashes were identical in every run:

| File | Before | After |
|---|---|---|
| `package.json` | `b69c5a1f393e89643bc4e7954f46806f37865ce525748fe947f83ecb8b191e40` | same |
| `cordis.patch.yml` | `5beed1e30594d76dd57c2e319ace22c8ccdfb3043892d0977f0a19a7dcf17500` | same |

Profile A already had the relay linked before this v2 work (the user installed it as a link).
The presence flags `dependency=true`, `row=true`, `installed=true` were true before and
after both runs; this run did not install or edit Profile A. The earlier v1 report's older
hashes predate the user's protected-profile link.

Both scratch homes (`.scratch-home` and `.scratch-home-projects`), the UI scratch home and
all probe hosts were removed. The evidence was copied before deletion.

## Wake-delay diagnosis and fix

The v1 ordering was:

1. `markJobReplied`;
2. `await ensured.handle.dispose()` for a resumed worker;
3. `wakeCoordinator`.

`handle.dispose()` stops the worker loop, waits for idle, unwinds its scope and drains/closes
the session write handle. It was the only plugin await between the early `repliedAt`
timestamp and the coordinator wake. For a resumed, large worker that await sat on the
critical path. That matches the measured `repliedAt -> wake` gap of ~2 min 12–15 s in Profile A.

Version 0.2.0 changes the order in `sendJob`:

1. mark the job replied;
2. queue the coordinator wake;
3. start the resumed worker's `dispose()` in the background;
4. return the tool result and let the coordinator's current turn finish;
5. when the background release settles, record `disposeMs` on the job.

The coordinator wake no longer waits for the worker release. Job records now carry
`wakeMode`, `wakeAt`, `wakeDelayMs`, `wakeMs` and `disposeMs`. In the old-11 v2 run normal
jobs recorded `wakeMode: "live"`, `wakeDelayMs` 5–7 ms, `wakeMs` 0–2 ms; a resumed worker's
background release recorded `disposeMs: 24`. The focused unit test
`a slow worker dispose does not delay the coordinator wake` gives the resumed worker a 500 ms
dispose and asserts the wake is queued before it finishes.

If the coordinator itself is closed, DSH must resume it before the wake can be appended.
That resume replays the coordinator transcript and is DSH behavior outside this plugin. The
timing fields distinguish it (`wakeMode: "resume"` and `wakeMs`); the README does not claim
to remove that cost.

## Unit tests

`node --test tests/*.test.mjs` — **13 / 13 pass**:

- v2 project persistence;
- one in-flight job per session and restart interruption;
- active plan stop on boot;
- plan completion refused while a job is in flight;
- pending plan rejection;
- real v1 profile file migration;
- unique names and one coordinator per session;
- per-project labels with global session busy rule;
- delete / coordinator-change guard while a job is in flight;
- malformed document handling;
- each project's independent wall-time timer;
- slow worker dispose does not delay the wake;
- client settings registration.

## What this run does not claim

- Profile A was not restarted by this session. The real Profile A migration will happen on the
  user's next Profile A restart; it was exercised against the saved v1 profile file and the same
  migration code.
- The browser smoke clicked **Reject** on UI Project 1 and verified the project scoping, but
  did not click Approve or Stop in the browser. Approve and Stop are covered by the host tool
  and settings-route tests and by `/relay approve` / `/relay stop` in the old tests.
- The scratch Host ran dummy sessions with `DSH_PERMISSION_MODE=danger-full-access` to avoid
  Windows sandbox ACL approval prompts. That is a test-only setting.
- No live Profile A, Project A or Project B session was used for either v2 run.
