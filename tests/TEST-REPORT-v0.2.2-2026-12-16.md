# Session relay v0.2.2 — resumed sessions stay in the sidebar

**Date:** 2026-12-16 (Europe/Berlin)
**Version:** `@npmghost/dsh-relay` **0.2.2**
**Runtime:** `@deepseek-ai/dsh-profile B-runtime` **0.2.2-rc.3**
**Result:** root cause fixed by retaining resumed agents; old 11 and new project
acceptance suites PASS; unit tests PASS; Settings-card browser smoke PASS; new
resume-sidebar browser regression PASS.

**Evidence:**
- `<checkout>\local evidence (removed)` — old 11 re-run (65 checks)
- `<checkout>\local evidence (removed)` — new project tests (37 checks)
- `<checkout>\local evidence (removed)`
  and `ui-resume-smoke.json` — resume + job + reply sidebar regression
- `<checkout>\local evidence (removed)` and the four
  `ui-settings-relay*.png` files — Settings-card smoke on 0.2.2

Historical reports remain: `TEST-REPORT-v0.2.1-2026-12-16.md`,
`TEST-REPORT-v2-2026-12-15.md` and `TEST-REPORT-2026-12-15.md`.

## Root cause

The runtime chain was as reported:

```text
relay resumed a closed session
  -> ctx.agents.resume()
  -> session/created -> api-session/added (the row appears)
  -> relay job completes
  -> handle.dispose()
  -> session/disposed -> api-session/removed
  -> the client drops the summary from sessions.list.byId
  -> the workspace sidebar skips a sessionIds entry with no summary
```

The relay was the caller of `handle.dispose()`. It did so for resumed workers after
the reply, and for resumed coordinators when a plan ended, was rejected/stopped,
failed to wake, or a project was deleted. A later relay dispatch resumed the session
again, which is why the row returned until the next reply.

## Fix

The relay no longer disposes resumed agents. It keeps a `retainedAgents` map keyed
by session id for the Host lifetime:

- a resumed worker's handle is retained as soon as `ctx.agents.resume()` returns,
  before the job runs and on every error/withheld path;
- a resumed coordinator's handle is retained when a wake resumes it, including
  plan-approval wakes;
- plan completion, stop, reject, a failed wake, project deletion and
  `relay.dispose()` no longer call `handle.dispose()`.

The handles are owned by the relay plugin's context; Cordis releases them when the
Host/plugin shuts down. During the Host lifetime each resumed session stays attached,
so `session/disposed` is not emitted and its sidebar row remains.

**Memory tradeoff:** one live agent per resumed worker or coordinator session.
The expected lane count is about 19, which is acceptable. This is documented in the
README under worker retention and known limits.

No DSH runtime file was patched. No storage, consent, migration or routing code was
changed. The only test-driver change is workspace-aware session creation used by the
browser regression.

The 0.2.0 wake ordering is preserved: the coordinator wake is still queued before
the tool returns. There is now no worker-release await at all. Job records still
carry `wakeMode`, `wakeAt`, `wakeDelayMs` and `wakeMs`. New jobs no longer set
`disposeMs`; the field remains in the schema for jobs written before 0.2.2.

## Sidebar regression test

`tests/ui-resume-smoke.mjs` creates a real worker session in a real workspace, sends
a setup prompt, then restarts the Host so the worker is closed. It creates a real
coordinator, a project and the worker label, opens the Web GUI, and confirms the
worker row is already in the sidebar. It then dispatches a real `relay_send` job to
the closed worker. The relay resumes the worker, the job writes its token and replies,
and after the reply the test waits and asserts the same sidebar row is still present.

Evidence (`ui-resume-smoke.json`):

- `workerBeforeLive: false` — the worker was closed before the relay dispatch;
- `workerAfterLive: true` — the relay retained its resumed agent;
- `before.rowPresent: true` and `after.rowPresent: true` — the row was in the sidebar
  before and after the job;
- after row text included `Completed\nTEST-RESUME-WORKER\nnow`;
- the job was `replied`, with `wakeMode: "live"`, `wakeDelayMs: 5`, `wakeMs: 2`, and
  no `disposeMs`;
- the relay-filtered browser console errors were empty.

Screenshot `ui-resume-20261216133730/ui-resume-session-row.png` shows the workspace
with `TEST-RESUME-WORKER` still listed.

## Unit tests — 14 / 14 PASS

Two focused retention tests were added/updated:

- `a resumed worker is retained, its session is not disposed at the wake` — the
  resumed worker handle's `dispose()` is a spy; it is never called, while the wake is
  queued, `wakeDelayMs < 250`, and `disposeMs` is undefined. The test waits 650 ms to
  confirm no delayed disposal happens.
- `a resumed coordinator is retained when an approved plan wakes it` — a closed
  coordinator is resumed by `approvePlanFromUser`; its handle's `dispose()` is never
  called on approval, stop or relay teardown, and the plan wake is delivered.

The existing 12 tests remain green. The old 11 test 7 now asserts the new contract:
`the relay kept its resumed worker attached for the host lifetime` with
`liveAfter: true` instead of the old disposed assertion. That is the only acceptance
expectation changed by this release.

## Acceptance re-runs

| Run | Result | Key evidence |
|---|---|---|
| Old 11 | **65 / 65 checks PASS** | `20261216132844`; boot `projects=1 names=["TEST"]`; T7 `liveAfter: true`; resumed TEST-GUI job `wakeDelayMs: 5`, `wakeMs: 2`, no `disposeMs` |
| New V2-1…V2-11 | **37 / 37 checks PASS** (V2-10 is the browser smoke) | `projects-20261216133125`; boot `projects=2 names=["P1","P2"]`; migration boot `projects=1 names=["Default project"] ... migrated=1` |
| Settings-card browser smoke | **PASS** | `ui-smoke.json`; both project rows, Reject scoped to P1, P2 pending, two worker adds through a delayed stale poll, duplicate error beside the worker form |
| Resume-sidebar browser smoke | **PASS** | `ui-resume-20261216133730`; worker closed before and live after, row present before and after |
| Unit tests | **14 / 14 PASS** | `node --test tests/*.test.mjs` |

One non-relay console line appeared in the resume smoke:
`[deepseek-account] account read failed Object` in the scratch profile. The
relay-filtered console errors were empty and the job/token/sidebar checks all passed.
The Settings-card smoke recorded no console errors.

## Profile A untouched

Profile A already had the relay linked before this run (the user installed it as a link).
This run did not install, edit or restart Profile A. Both 0.2.2 acceptance runs recorded
the same hashes before and after:

| File | SHA-256 before | After |
|---|---|---|
| `package.json` | `b69c5a1f393e89643bc4e7954f46806f37865ce525748fe947f83ecb8b191e40` | same |
| `cordis.patch.yml` | `5beed1e30594d76dd57c2e319ace22c8ccdfb3043892d0977f0a19a7dcf17500` | same |

The presence flags `dependency=true`, `row=true`, `installed=true` were true before
and after each run. All scratch homes (`.scratch-home`, `.scratch-home-projects`,
`.ui-scratch-home`, `.ui-resume-home`) and probe hosts were removed after evidence
was copied out.

## What this run does not claim

- Profile A was not restarted. It picks up 0.2.2 on its next restart; the migration code
  and the real v1 fixture were re-tested unchanged.
- The browser regression covers the resumed **worker** row. Coordinator retention is
  covered by the unit test; no browser test creates a closed coordinator and checks
  its row.
- The resume smoke created its worker and coordinator in a scratch workspace with
  dummy `TEST-*` sessions and model turns. No Profile A, Project A or Project B session was used.
- The scratch hosts run with `DSH_PERMISSION_MODE=danger-full-access` so the Windows
  sandbox ACL provisioner cannot turn a token write into an approval prompt.
