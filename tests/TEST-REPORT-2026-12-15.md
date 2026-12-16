# Session relay — acceptance report

**Date:** 2026-12-15 (Europe/Berlin)
**Runtime under test:** `@deepseek-ai/dsh-profile B-runtime` **0.2.2-rc.3**
**Node:** v24.22.1
**Result:** **11 / 11 acceptance tests PASS** (65 checks, 0 failures)
**Evidence:** `<checkout>\local evidence (removed)`
**Scratch home:** `<checkout>\.scratch-home` — removed

## What was run

The full run was:

```text
node tests/acceptance.mjs --keep-on-failure
```

The script created a throwaway `DSH_HOME` under the project, made a `probe` profile from the
shipped Web template, copied `.credentials.yaml` into that scratch home, configured the default
model (`deepseek-account` / `deepseek-flash`), and installed only two bundles into the scratch
profile:

- `@npmghost/dsh-relay` from `<checkout>`
- `@local/relay-test-driver` from `tests/driver` (a disposable acceptance driver)

The host was booted with the shipped `dsh-profile B-host` CLI on an ephemeral port with
`--no-open`. Test sessions were created through `ctx.sessionController`, the same Host controller
the Web GUI uses, and named **TEST-COORD**, **TEST-LANE-A**, **TEST-LANE-B**, **TEST-LIVE**,
**TEST-GUI**, **TEST-COORD-PLAN**, and **TEST-COORD-GUARD**. Their only work was writing token
files under the scratch tree. No real brief, real project, Project A session, Project B session, or Profile A
session was used.

The scratch host ran the dummy sessions with `DSH_PERMISSION_MODE=danger-full-access` so the
Windows sandbox ACL provisioner could not turn a token write into an approval prompt. This is a
test-harness setting on the throwaway host only; it is not the configured configured mode and it does
not change relay transport or the consent gate. Every test prompt still targeted only
`scratch/token-*.txt` under the scratch workspace.

The driver was used only to create sessions, send user-role prompts, force named tool calls,
execute `/relay` commands, and inspect/resume sessions for evidence. It is not part of the
production plugin and was not installed anywhere else.

## Summary

| # | Acceptance test | Result | Key evidence |
|---|---|---|---|
| 1 | Roster persists across a host restart; data dir has the JSON; boot log shows it loaded | **PASS** | `relay.json` 3,632 bytes; boot line `coordinator=session-placeholder… workers=4 plan=done storage=file`; 8 jobs restored |
| 2 | Step mode: wake worker, worker writes token file, coordinator is woken, reads reply and reports | **PASS** | `scratch/token-A.txt = TOKEN-20261215173533-A`; worker job message; coordinator report `TEST-LANE-A replied: "TOKEN-20261215173533-A done."` |
| 3 | Consent gate: forced `relay_send` from a relay-wake turn is refused; no second dispatch until a user message | **PASS** | Forced call returned `Error: consent gate: Step mode refuses relay_send…`; jobs stayed 1; after a real user prompt, `relay_send` succeeded and jobs became 2 |
| 4 | One job per worker: second `relay_send` to a busy worker is refused with a clear error | **PASS** | `Error: worker TEST-LANE-B already has a job in flight`; first job completed and wrote `token-B.txt` |
| 5 | Plan mode: 2-step plan runs to completion without user messages; stop command halts a running plan; completion is refused while a job is in flight | **PASS** | Plan `de7cf85b…` became `done` with `dispatches=2`, `relayTurns=3`; both plan token files exist; plan coordinator had no `source.kind:user` message; plan `d2507027…` stopped with `dispatches=1`; guard plan `5f291acb…` refused completion while job `36c1fc05…` was `inflight`, then completed normally after the reply |
| 6 | Message identity: after every wake, the target can still be resumed | **PASS** | Seven sessions resumed after wakes; all messages carried `id`; coordinator seq 89/92, lanes 133/76, guard 58, etc. |
| 7 | GUI-created session is resumed by the relay (probe's unverified case 1) | **PASS** | TEST-GUI was closed; relay resumed it, wrote `token-gui.txt`, kept its user history and relay job, then disposed it |
| 8 | Live session receives a relay followup (probe's unverified case 2) | **PASS** | TEST-LIVE was live/idle, relay job completed, it wrote `token-live.txt`, and it was still live afterwards |
| 9 | Auth fence: unauthenticated GET on the settings route returns 401/403 | **PASS** | Unauthenticated `GET /plugins/dsh-relay/state` → 401; authenticated → 200 |
| 10 | No outbound network API in the Host half | **PASS** | Zero hits in `src/index.js`, `src/store.js`, `src/relay.js` for URL schemes, `fetch(`, `node:http/https/net/dgram`, WebSocket |
| 11 | Restart mid-flight: in-flight job becomes `interrupted`; user is told; nothing silently re-sent | **PASS** | Job `fcc4bd53-aa51-44da-8e3c-aaac0caa3215` became `interrupted`; boot line named `interruptedJobs=…`; persisted notice says "not re-sent"; jobs 10 before kill, 10 after boot, 10 later |

### The 11 tests in detail

**1. Roster persistence.** After the first host was stopped and a second host booted on the same
scratch home, the state route returned the same coordinator and the four workers
(TEST-GUI, TEST-LANE-A, TEST-LANE-B, TEST-LIVE), plus the eight jobs from the first host. The
data directory contained `relay.json` (3,632 bytes, version 1). The Host boot line was:

```text
[dsh-relay] loaded roster: coordinator=session-placeholder workers=4 plan=done storage=file
```

**2. Step mode.** The coordinator (a real model session with the relay tools) dispatched
`relay_send("TEST-LANE-A", …)`. The live lane wrote
`scratch/token-A.txt` containing exactly `TOKEN-20261215173533-A`. The worker received the job as
a `dsh-relay`-sourced user-role message with an id. The relay woke the coordinator with
`[relay: lane reply from TEST-LANE-A]` and the token reply. The coordinator's report was:

```text
TEST-LANE-A replied: "TOKEN-20261215173533-A done."
```

**3. Consent gate.** Immediately after that report, the test forced
`relay_send("TEST-LANE-A", …)` through the tool pipeline against the coordinator's wake turn.
The relay refused before creating a job:

```text
Error: consent gate: Step mode refuses relay_send from a relay-wake turn.
Report the lane reply to the user and wait for the user to speak again, or approve an active plan.
```

The job count was unchanged (1 before, 1 after). The test then sent a real user-role prompt to
the coordinator; the next forced `relay_send` succeeded and the job count became 2. The gate reads
the last **turn origin** (a user-authored message or a relay wake), not the last raw user-role
message, because runtime-context, skill-catalog, and time-context messages are also delivered as
user-role entries. The refusal is in the tool, not prompt advice.

**4. One job per worker.** The test started a job to TEST-LANE-B and waited until the relay state
showed it `inflight`. A second call to the same worker then returned:

```text
Error: worker TEST-LANE-B already has a job in flight
```

The first call completed normally and wrote `scratch/token-B.txt` with `TOKEN-20261215173533-B`.

**5. Plan mode.** With a fresh blank coordinator, `relay_plan_start` parked a 2-step plan
(`de7cf85b-8035-48b5-a4af-feee06e57ebe`). User approval through the settings route woke the
coordinator; it dispatched TEST-LANE-A and TEST-LANE-B, read their replies, and called
`relay_plan_complete`. The plan became `done` with `dispatches=2`, `relayTurns=3` (approval wake +
two lane wakes), and both `token-plan-A.txt` / `token-plan-B.txt` matched their tokens. The plan
coordinator's session contained no `source.kind: user` message; it ran on relay wakes alone.

A second plan (`d2507027-6d50-4172-b8ea-c5963f1b7ece`) was then started. The test kept the
coordinator busy with a long user turn and approved the plan with `/relay approve` while its
status was `running`; the approval wake appeared **after** the busy turn's assistant reply (user
message index 19, plan-approved wake index 21), proving the wake was queued, not dropped. A first
dispatch started; `/relay stop` then stopped the plan. Final state: `stopped`, `dispatches=1`
(plan had 3 steps), no job after the stop.

**Completion guard (part of test 5).** A fresh guard coordinator received a 1-step plan
(`5f291acb-62f4-45bd-b089-19640823a02d`). The test kept that coordinator busy, approved the plan
with `/relay approve`, and forced a real `relay_send` job to TEST-LANE-A. While that job was
`inflight`, the test forced `relay_plan_complete`:

```text
Error: cannot complete the plan while a worker is still running; wait for its reply or stop it
```

After the refusal the plan was still `active` and job `36c1fc05-c2d0-49ee-b818-497f4181afc1` was
still `inflight`. The job then completed and wrote `scratch/token-guard.txt` with
`TOKEN-20261215173533-GUARD`. The next forced `relay_plan_complete` returned
`Plan 5f291acb-62f4-45bd-b089-19640823a02d is done.` and the plan state became `done`.

**6. Message identity.** The host was restarted, then the driver resumed seven sessions:
TEST-COORD, TEST-LANE-A, TEST-LANE-B, TEST-LIVE, TEST-GUI, TEST-COORD-PLAN, and
TEST-COORD-GUARD. All resumed. Every message returned by each resumed session carried a non-empty
`id`. TEST-COORD and TEST-COORD-PLAN had 4 relay wakes each, TEST-COORD-GUARD had 2;
TEST-LANE-A had 5 relay job messages, TEST-LANE-B 2, TEST-LIVE 1. This is the proof the probe's
"event lacks an identified message" poison case did not occur.

**7. GUI-created session.** TEST-GUI was created through `ctx.sessionController` with its own
user-role history, then the host restart closed it. Before dispatch it was not live. The relay
resumed it from disk, delivered the job, captured its reply, wrote `token-gui.txt`, and disposed
its resumed agent. Its persisted session still contains its original user message and the relay
job message, both identified.

**8. Live session.** TEST-LIVE was live and idle before dispatch. The relay used the live-agent
path (`ctx.agents.get` + `followup`), waited for the turn, wrote `token-live.txt`, and left the
live agent live afterwards. This is the probe's unverified case 2.

**9. Auth fence.** An unauthenticated `GET /plugins/dsh-relay/state` returned `401`. A
credentialed GET returned `200`. The route registers as a `prefix` and fences every request
before reading state, including unknown paths and non-GET methods.

**10. No outbound network.** The static scan covered `src/index.js`, `src/store.js`, and
`src/relay.js` and looked for `http://`, `https://`, `fetch(`, `node:http`, `node:https`,
`node:net`, `node:dgram`, `WebSocket`, and dynamic `node:http(s)` imports. Zero hits.

**11. Restart mid-flight.** A real `relay_send` to TEST-LANE-B was started and observed
`inflight`, then the host was killed with `SIGKILL`. On the next boot:

- the job became `status: "interrupted"` with `error: "host restarted while the job was in flight"`;
- the boot line contained `interruptedJobs=fcc4bd53-aa51-44da-8e3c-aaac0caa3215`;
- the persisted notice read
  `Job fcc4bd53-aa51-44da-8e3c-aaac0caa3215 to TEST-LANE-B was interrupted by a host restart; it was not re-sent.`
- job count was 10 before the kill, 10 after the boot, and 10 two seconds later — no silent resend.

## Extra verification

- **Plan-completion guard:** a unit test (`a plan cannot complete while a job is in flight`) pins
  the store rule, and the acceptance run above forces the tool while a plan job is `inflight` and
  then completes normally after the reply.
- **Approval wake while the coordinator is busy** was exercised inside test 5. The coordinator
  status was `running` when `/relay approve` ran; the approval wake was delivered after the busy
  turn's assistant reply. It is a complete relay message with its own `id` and `role`.
- **Unit tests:** `node --test tests/*.test.mjs` — 7/7 pass (store persistence, one-in-flight and
  restart interruption, active-plan stop on boot, pending-plan rejection, plan completion guard,
  malformed document handling, client settings registration).
- **Browser smoke:** `node tests/ui-smoke.mjs` opened the real page in Edge headless, opened
  **Settings → Relay** on a throwaway home with a seeded pending plan, and verified the rendered
  title, roster, both workers, both plan steps, and the **Approve** / **Reject** buttons. It wrote
  `local evidence (removed)` and `local evidence (removed)`. No relay-related
  console errors were recorded. The Approve action was exercised through the same settings route
  by test 5; the stop action was exercised by `/relay stop` in test 5. The browser smoke did not
  click the card buttons, and the active-plan Stop button was not rendered in its pending-plan
  snapshot.
- **UI contrast fix:** the first smoke screenshot showed the Approve button with a theme-coloured
  background and the same-coloured label. The primary button was changed to a fixed blue/white
  pair and the smoke was re-run; the screenshot now shows a visible **Approve** label.

## Profile A was untouched

`<profile-a>` was not installed into and not modified. The before/after hashes
in the run's `profileA-before.json` and `profileA-after.json` are identical:

| File | SHA-256 before | SHA-256 after |
|---|---|---|
| `package.json` | `1fa4f87622e35632d967691d59f7f21e6013eff5d49813c255ba31b8741d0c49` | same |
| `cordis.patch.yml` | `49bda3dda46bf40ddcfb847508c0b6e5b7f1798f8d1aeb064c45c92121b191a4` | same |

The after check also confirms:

- no `@npmghost/dsh-relay` dependency in the Profile A `package.json`;
- no `dsh-relay` row in the Profile A `cordis.patch.yml`;
- no `<profile-a>/node_modules/@npmghost/dsh-relay` directory.

The only profile file read by the run was `.credentials.yaml`, copied into the scratch home so a
model turn could run. That copy was deleted with the scratch home. Profile A was not installed and no
Profile A session was used. **Statement: Profile A was untouched.**

## Cleanup

- The three probe hosts were killed.
- `<checkout>\.scratch-home` was removed and confirmed absent.
- `<checkout>\.ui-scratch-home` was removed and confirmed absent.
- Evidence was copied to `local evidence (removed)` before deletion. The run directory
  contains `evidence.json`, `console.log`, `host-1.log`, `host-2.log`, `host-3.log`,
  `relay.json`, `install-relay.log`, `install-driver.log`, `profileA-before.json`,
  `profileA-after.json`, and `files/token-*.txt`.
- The UI evidence is `local evidence (removed)` and
  `local evidence (removed)`.

## What this run does not claim

- Profile A was not installed, so no Profile A session was exercised with the relay. Installation is
  deliberately left to the user's explicit go-ahead after reviewing this report.
- The browser smoke rendered and inspected the settings card; it did not click Approve/Reject/Stop
  in the browser. Those host actions were exercised by the settings route in test 5 and by the
  `/relay` commands in test 5. The UI buttons call that route.
- The scratch Host ran dummy sessions with `DSH_PERMISSION_MODE=danger-full-access` to avoid
  Windows sandbox ACL provisioning prompts. That is a test-only setting; the relay does not
  depend on it.
