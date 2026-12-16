# Session relay v0.2.3 — DSH 0.3.0-rc.x compatibility

**Date:** 2026-12-16 (Europe/Berlin)
**Version:** `@npmghost/dsh-relay` **0.2.3**
**Result:** the DSH 0.3.0 Host connection API works, the Settings card loads, and all
suites pass on both runtimes. No install into Profile A or profile B. The original
0.2.3 release was published and then unpublished for a privacy scrub; this scrubbed
source is not republished until the package lock expires.

## Runtimes exercised

| Runtime | Launch path used | dsh / cordis | Node |
|---|---|---|---|
| **0.2.2-rc.3** (Profile A) | `<runtime-0.2.2-node>` + `<runtime-0.2.2-cli>` | 0.2.2-rc.3 / 4.1.0 | 24.21.0 |
| **0.3.0-rc.3** (stock app.asar) | `<runtime-0.3.0-exe>` in `ELECTRON_RUN_AS_NODE=1` mode + `app.asar\dsh\node_modules\@deepseek-ai\dsh-profile B-host\lib\cli.js` | 0.3.0-rc.3 / 4.2.1 | 24.22.3 |

The 0.3.0 invocation is exactly what
`<runtime-0.3.0-launcher>` launches. The harness calls
the stock executable directly so the arguments are unambiguous; the recorded
`runtimeLauncher` is the `dsh.cmd` path.

## Fix

`src/index.js` now handles both connection generations:

- 0.2.2 has `connection.requestRejection(req)`; use it.
- 0.3.x removed that method. `connection.admit(req)` returns either a
  `{ rejection }` (401/403) or an authenticated admission. The fence returns the
  rejection, or allows the request on an admission.
- `registerRoute` builds the `ctx.inject` deps as `['webServer', 'connection']`
  plus `'connection.authentication'` only when `ctx.get('connection.authentication')`
  exists. 0.3.x `admit()` reads `connection.authentication` and Cordis requires the
  declaring fiber to inject it. 0.2.2 has no such service, so an unconditional
  inject would leave the route fiber inactive on Profile A.
- A missing connection or any exception still yields 403.

The test-only driver mirrors the same fence and conditional inject so its routes
work on 0.3.0 scratch profiles.

No tool, consent, project, wake, retained-agent, migration, storage or UI behavior
changed.

## Package metadata

- `version`: `0.2.3`.
- `engines.dsh`: `>=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0-0`.
- `@deepseek-ai/dsh-client-locale` and `@deepseek-ai/dsh-client-ui-settings` peers:
  the same range.
- `@deepseek-ai/cordis` peer: `>=4.1.0 <4.3.0` (accepts 4.1.0 and 4.2.1).
- `CHANGELOG.md` added to `files`; the README documents the runtime compatibility.

The runtime's plugin-manager engine check uses `engines.dsh` with
`semver.satisfies(..., { includePrerelease: true })`; an own `engines.dsh` decides
the check and peer dependencies are ignored for it. Both 0.2.2-rc.3 and
0.3.0-rc.3 satisfy the range. A 0.3.0 scratch install of the linked checkout
succeeded and logged the expected pnpm warning that a linked package's peers are
not resolved from the target `node_modules`; the runtime still loaded the plugin.

## Verification on both runtimes

| Suite | 0.2.2-rc.3 | 0.3.0-rc.3 |
|---|---|---|
| Settings route without credential | **401 unauthorized** | **401 unauthorized** |
| Settings route with credential | **200 JSON** | **200 JSON** |
| Settings → Relay card loads | **PASS** (`ui-smoke`) | **PASS** (`ui-smoke`) |
| Old 11 acceptance | **68 / 68 PASS** | **68 / 68 PASS** |
| Project acceptance | **40 / 40 PASS** | **40 / 40 PASS** |
| Resume-sidebar browser regression | **PASS** | **PASS** |
| Unit tests | **14 / 14 PASS** | runtime-agnostic |

The route checks are T9 in each old-11 acceptance run. The card smoke covers both
projects, scoped Reject, the two-worker delayed-poll test and the worker-form error.
The resume smoke still confirms `workerBeforeLive: false`, `workerAfterLive: true`,
and the sidebar row before and after the reply on both runtimes. The unit tests are
the same 14 tests; they do not boot a runtime.

## Evidence

**0.2.2-rc.3:**
- `local evidence (removed)` — old 11, 68 checks
- `local evidence (removed)` — projects, 40 checks
- `local evidence (removed)` — Settings card
- `local evidence (removed)` — resume sidebar

**0.3.0-rc.3:**
- `local evidence (removed)` — old 11, 68 checks
- `local evidence (removed)` — projects, 40 checks
- `local evidence (removed)` — Settings card
- `local evidence (removed)` — resume sidebar

The old-11 runs include the route 401/200 checks. The 0.3.0 evidence directories also
contain the plugin-manager install logs. The resume smoke recorded one non-relay
console line on each runtime: `[deepseek-account] account read failed Object` in the
scratch profile. The relay-filtered console errors were empty; the card smoke
recorded zero console errors.

## Profile A and profile B untouched

No test installed into, edited, or booted the Profile A or profile B. The harness
read their config hashes and relay presence; the test scratch homes are separate.
Final hashes:

| File | SHA-256 |
|---|---|
| Profile A `package.json` | `b69c5a1f393e89643bc4e7954f46806f37865ce525748fe947f83ecb8b191e40` |
| Profile A `cordis.patch.yml` | `5beed1e30594d76dd57c2e319ace22c8ccdfb3043892d0977f0a19a7dcf17500` |
| Profile B `package.json` | `015088de5c1d2b6905ab704a4369b7f0aeeb12c2c1872964c65947a695bd7261` |
| Profile B `cordis.patch.yml` | `6bce83c900c9adb0c41b5cf225e553e1d441a1b83db6c10a0e392e6f5edd1fec` |

Profile A's own relay data changed during this session because the live profile A host is
running and writing it; it is now a version-2 file with three projects. The harness
records a live relay-data hash change as a note rather than a failure. The final hash
is `e7e89024252674d1c702815857f94f0625b52c3d0b750ef93b71ae052be59b63`. This is not a
test write: every test used `.scratch-home-*` / `.ui-*-home-*` throwaway homes. The
profile B has no relay dependency, row, install or data. The Profile A and profile B
config hashes above were identical before and after every run.

## Not claimed

- 0.3.0-rc.3 was the only 0.3.0 prerelease tested. The range also declares
  0.3.0-rc.2 and the 0.3.0 stable line.
- The harness invokes the stock 0.3.0 executable directly with the same environment
  and CLI path as `dsh.cmd`; it does not depend on the `.cmd` shell wrapper itself.
- No runtime file was patched.
- The browser tests use only throwaway `DSH_HOME` profiles and dummy `TEST-*`
  sessions; no Profile A, Project A or Project B session was used.

## Release preparation

The release checks above were re-run after the fixture scrub. The same results
hold: old 11 68/68, projects 40/40, both browser smokes, unit 14/14.

- The saved v1 profile fixture at
  `tests/fixtures/relay-v1-2026-12-15.json` now uses generic placeholder session ids
  (`session-placeholder…` coordinator, `session-placeholder…` worker). The structure,
  job ids, statuses and timestamps are unchanged; the migration tests still cover
  the same shape. Every occurrence of the two old ids in reports, evidence and
  console logs was replaced, including the fixture and the retained UTF-16
  console logs.
- The supplied README screenshot (`screenshot.png`, shipped in the npm package)
  has only the one visible real coordinator id replaced with the generic placeholder
  coordinator id; project names were blurred in the supplied image and remain so.
- `package.json` has `repository`, `bugs`, `homepage`, the screenshot in `files`,
  and the existing `engines`/peer ranges. `CHANGELOG.md` is included.
- A byte scan of every repository file (UTF-8 and UTF-16) found no occurrence of
  the two real session ids. The original release was withdrawn for the privacy
  scrub; this scrubbed source is not republished.
