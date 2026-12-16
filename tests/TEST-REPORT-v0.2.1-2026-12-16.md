# Session relay v0.2.1 — Settings card fixes

**Date:** 2026-12-16 (Europe/Berlin)
**Version:** `@npmghost/dsh-relay` **0.2.1**
**Runtime:** `@deepseek-ai/dsh-profile B-runtime` **0.2.2-rc.3**
**Result:** all three reported Settings card bugs fixed and covered; old 11 and new project
acceptance suites re-run PASS; unit tests PASS; browser smoke PASS.

**Evidence:**
- `<checkout>\local evidence (removed)` — old 11 re-run (65 checks)
- `<checkout>\local evidence (removed)` — new project tests (37 checks)
- `<checkout>\local evidence (removed)` — browser smoke with the two-worker test
- `<checkout>\local evidence (removed)`
- `<checkout>\local evidence (removed)`

Historical reports remain: `TEST-REPORT-v2-2026-12-15.md` and
`TEST-REPORT-2026-12-15.md`.

## Scope

Only the Settings card's client-side state and rendering changed (`src/client.js`), plus the
version, README, tests and this report. Storage, consent, routing, tools, migration and the
Host half were not changed. The two acceptance suites were re-run against 0.2.1 to confirm
the host semantics still pass.

## Bug 1 — Add-worker fields kept the previous row's values

**Fix:** a successful `add-worker` now clears both `label` and `workerSession` and returns
focus to the label input. Error paths do not run that callback, so both values stay for
correction. The label input has a ref used for the focus.

**Evidence from the browser smoke** (`ui-smoke.json`):

- first successful add: `labelValue: ""`, `sessionValue: ""`, `labelFocused: true`,
  worker row `UI-NEW-A` present;
- second successful add: `labelValue: ""`, `sessionValue: ""`, `labelFocused: true`,
  rows `UI-NEW-A` and `UI-NEW-B` both present;
- failed duplicate add: `labelValue: "UI-NEW-A"`, `sessionValue: "session-ui-dup"`,
  values kept as required.

## Bug 2 — New worker row sometimes did not appear until Settings was reopened

**Diagnosis:** the action response shape was correct — it already contained the full
`projects` list. The stale render was a poll race. The card refreshes `GET /state` every
3 seconds. A poll that starts before or during an add can return the old roster after the
action response; it then replaced the fresh snapshot. This matches "sometimes": it depends
on whether a poll is in flight when Add is clicked.

**Fix:** the client now versions reads against actions:

- `actionVersion` is incremented when an action starts and again when it succeeds;
- every poll records the version and a read sequence at start;
- a poll response is applied only if it is still the latest read and its version equals the
  current `actionVersion`;
- the action response is applied directly and remains authoritative.

An in-flight or overlapping poll carrying the old roster is therefore discarded.

**Coverage:** the browser smoke installs a delayed `fetch` wrapper for
`GET /plugins/dsh-relay/state`. The wrapper reads the old roster, holds the response for
1500 ms, then returns it. While that poll is in flight, the test adds TWO workers in a row
to the same project (`UI-NEW-A`, `UI-NEW-B`) using the visible form. It then waits for the
stale response and asserts, without closing or reopening Settings:

- `sawPoll: true`, `stalePoll: { inFlight: 0, delayed: 1 }` — the stale response really was
  delivered;
- the worker section still contains both `UI-NEW-A` and `UI-NEW-B`;
- the host state contains both workers with their session ids.

Screenshot `ui-settings-relay-workers.png` shows the three rows (the existing
`UI-LANE-B` plus the two new ones) and the focused, cleared label input.

## Bug 3 — Worker errors printed at the bottom and were easy to miss

**Fix:** the same message state is now shown beside the worker form for add/remove worker
actions (`messageContext: "worker"`). The bottom of the card still carries general errors
and the "Saved." confirmation; the worker error is not duplicated at the bottom.

**Coverage:** the browser smoke adds a duplicate label `UI-NEW-A` with
`session-ui-dup`. The action fails; the test asserts:

- the error element is inside `[data-relay-worker-section]`
  (`errorInSection: true`, `errorVisible: true`);
- its text is
  `Error: worker label UI-NEW-A already exists in project "UI Project 2"`;
- both inputs kept their values (`UI-NEW-A`, `session-ui-dup`).

Screenshot `ui-settings-relay-worker-error.png` shows the error directly under the Add
row, with both values still in place. No relay-related console errors were recorded.

## Re-run results

| Run | Result | Evidence |
|---|---|---|
| Old 11 acceptance | **65 / 65 checks PASS** | `local evidence (removed)` |
| New V2-1…V2-11 project acceptance | **37 / 37 checks PASS** (V2-10 is the browser smoke) | `local evidence (removed)` |
| Unit tests | **13 / 13 PASS** | `node --test tests/*.test.mjs` |
| Browser smoke | **PASS** (projects, plan scoping, two worker adds through stale poll, worker error placement) | `local evidence (removed)` |

The old 11 run used the single project `TEST` and booted with
`projects=1 names=["TEST"] storage=file`. The new project run booted with
`projects=2 names=["P1","P2"] storage=file`; its migration phase booted with
`projects=1 names=["Default project"] storage=file migrated=1`. The migration test still
loads the real v1 profile fixture losslessly.

## Profile A untouched

Profile A already had the relay linked before this run (the user installed it as a link). This
run did not install, edit or restart Profile A. Both 0.2.1 acceptance runs recorded the same
hashes before and after:

| File | SHA-256 before | After |
|---|---|---|
| `package.json` | `b69c5a1f393e89643bc4e7954f46806f37865ce525748fe947f83ecb8b191e40` | same |
| `cordis.patch.yml` | `5beed1e30594d76dd57c2e319ace22c8ccdfb3043892d0977f0a19a7dcf17500` | same |

The presence flags `dependency=true`, `row=true`, `installed=true` were true before and
after each run. All scratch homes (`.scratch-home`, `.scratch-home-projects`,
`.ui-scratch-home`) and probe hosts were removed after evidence was copied out.

## What this run does not claim

- No Host/storage/consent/routing change was made; those paths are covered only by the
  re-run acceptance suites, not by new host tests.
- The browser smoke clicked **Reject** on UI Project 1 and the worker Add button; it did
  not click Approve or Stop in the browser.
- The scratch hosts used dummy `TEST-*` sessions with
  `DSH_PERMISSION_MODE=danger-full-access`; no Profile A, Project A or Project B session was used.
