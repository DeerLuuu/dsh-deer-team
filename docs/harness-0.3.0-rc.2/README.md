# DeepSeek Harness 0.3.0-rc.2 migration record

This record covers the **AgentTeams 0.8.0** adaptation to the released
`@deepseek-ai/dsh@0.3.0-rc.2` line. The previous recommended target was
`0.2.2-rc.4`.

## Host identity inspected

| Surface | Version |
| --- | --- |
| `@deepseek-ai/dsh` | `0.3.0-rc.2` |
| `@deepseek-ai/cordis` | `4.2.0` |
| `@deepseek-ai/schemastery` | `3.20.0` |
| React / React DOM | `19.3.1` |
| Node.js (this machine) | `24.13.0` |

The running Web host was the globally installed
`C:\Users\17359\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh` package.
`scripts/doctor.mjs` now resolves the plugin's own development baseline to
0.3.0-rc.2 and reports 378 identity checks passing with a single Cordis and
DSH closure.

## Changed surfaces and migration

### Version policy and peer ranges

- `compatibility.json`: `hostRange` is `^0.3.0`; `0.3.0-rc.2` is the sole
  `recommended` target. `0.2.2-rc.4` becomes the previous recommended preview;
  all older 0.2/0.1 targets remain enumerated with exact peer arms.
- Every `@deepseek-ai/dsh*` peer declares `^0.3.0 || 0.3.0-rc.2 || ...old exact arms...`.
- Development dependencies and pnpm overrides are pinned to
  `0.3.0-rc.2`; Cordis is `4.2.0`, schemastery `3.20.0`, React/React DOM are
  `19.3.1`, and `@types/react`/`@types/react-dom` are `~19.3`.
- React 19 is a runtime requirement for the client. The client bundle keeps
  React external. Existing package-root imports from `dsh-client-ui-*` keep
  working through Harness's documented compatibility path; the `/client`
  spelling remains the preferred one for new code.
- A synthetic native tool-registry dev dependency was added for the standalone
  capability harness (`@deepseek-ai/dsh-tool-registry-native` 0.3.0-rc.2).
  ToolsService's removed `mode: 'native'` config is replaced by this root
  registry plugin.

### Continuable subagent providers

0.3 removes `SubagentProvider.prepareContinuable()` and uses the declarative
`continuable: true` flag. `spawnMember` accepts either shape and no longer
calls the removed `ctx.subagents.list()` surface. The start request remains
flat on the activation spec (`parent`, `prompt`, `agentOptions`, ...); the
compatibility adapter now spreads it at top level for 0.2.2+ and 0.3.

The legacy `capabilities.persona` and `capabilities.toolFilter` fields were
removed from the 0.3 public type. They are read structurally so older hosts
still use the request channels, while 0.3 relies on the child's scoped setup
hooks.

### Model routing: Agent.model

0.3 removes the mutable `ModelSelectionRef` prompt-assembly hook and makes
model selection Agent-owned:

- `installModelSelection` now takes only the scoped context.
- Initial and cold-resumed member routes are recorded with
  `Agent.model.select(...)` before the first step; an identical live option
  route is left untouched.
- Fallback selection is recorded durably with `Agent.model.select(...)`. A
  step's provider/model is fixed at step preparation, so 0.3 cannot switch
  and retry an already prepared step; the current failed turn surfaces to the
  host and the next turn uses the fallback. Older hosts keep the in-step
  mutable-reference retry path.

### Raw Web route authentication

0.3 removes `HostConnectionService.requestRejection(req)` and exposes
`admit(request)` with `{ peer } | { rejection }`. The raw Web route gate now
calls `admit({ headers, socket, method, url })`; the 0.2
`requestRejection(req)` path is retained for older hosts. Missing or
throwing gates fail closed with 503, and 401/403 responses keep the
`cache-control: no-store` guard.

There is a second Cordis 4 trap: `HostConnectionService.admit` reads its
`connection.authentication` sub-service through the caller's access context.
Calling it through a plain `ctx.get('connection')` value made every
authenticated request throw `cannot get property "connection.authentication"
without inject` and return 503. The gate is now resolved through an
inject-scoped child (`ctx.inject(['connection', 'connection.authentication'],
...)`); the initial plain lookup remains only as the 0.2 fallback. After this
fix the live state route returns 200 in the authorized browser and 401
without authentication.

### Stopping team members without closing the captain tree

`0.3` makes `drainDescendants(parents)` add the captain's root to a permanent
`closingRoots` set. Using it for a halt/delete therefore closes admission for
every later member spawn in that captain session — a subsequent team creation
fails with `subagent tree ... is draining`.

The plugin now retains each `startActivation()` handle's `dispose()` and uses
it for the halted team's member ids. A member whose handle was lost across a
plugin reload is interrupted by user authority and awaited via `whenIdle()`.
Older hosts with the targeted drain still use it; `drainDescendants` is only a
last-resort fallback when the host has no `interrupt` API.

### Waking an idle member after its first task (cold restore)

A live wake test (`wake-smoke`, one member `probe`) exposed a second 0.3
regression. The member's first task completed normally, but every later
`deers_team_send_message` returned `delivered via mailbox`; subsequent
`deers_team_reassign_task` calls also left the task pending. The member
stayed `idle/ready` and the message remained unread. The root cause was
inside host cold restore: `SubagentRuntime.sendMessage` called our child
setup hook, which compared the saved team route against
`descriptor.agentProvider` / `descriptor.agentModel`. Harness 0.3 removed those
descriptor fields — the resolved route now lives in the session's
`model/selection` projection, exposed by `Agent.model.current()` — so the
hook threw `saved model route for member "probe" does not match its subagent
descriptor`. The host wrapped that error as
`SubagentError: subagent "<id>" is unavailable (NOT_RESUMABLE)`, and the
plugin's delivery path correctly classified it as mailbox-only.

The member setup now checks `Agent.model.current()` when the descriptor has no
legacy route fields, and keeps the old descriptor check for 0.2 hosts. A
regression test covers a 0.3 descriptor without `agentProvider/agentModel`.
After the fix the same `send_message` returned `delivered via wake` and the
member replied `WAKE_OK`; the message was marked read. This is included in
**0.8.0**.

## Verification commands and evidence

Run from the plugin checkout:

```sh
pnpm typecheck
pnpm test
pnpm build
node scripts/verify.mjs
node --test scripts/compatibility.test.mjs
node --test scripts/capabilities.test.mjs
node --test scripts/harness-compat-tdd.mjs
node scripts/web-routes-verify.mjs
node scripts/doctor.mjs
```

Observed on 0.3.0-rc.2:

- `plugin_manager install_bundle` of the 0.8.0 package: bundle enabled,
  application `applied`.
- `include:deers-agent-team` is `active`.
- The host tool registry exposes all 29 `deers_team_*` tools and
  `deers_team_status` returns the normal no-active-team response.
- Raw `GET /plugins/deers-dsh-agent-team/state` without authentication
  returns **401**; with the real browser session it returns **200**.
- The 0.2.2-era mutable route reference and real capability harness were
  updated to the 0.3 API: batch execute (`calls`, raw JSON arguments), native
  tool registry root, projection admission stub for the low-level prompt
  harness, and Agent.model observation. The two PTC-only subtests are
  diagnostic-only in the low-level harness because the full PTC runtime is
  not mounted there; the live host supplies that composition.
- `pnpm test`: **112 passed** across 14 files.
- `node scripts/verify.mjs`: **all checks passed**.
- compatibility tests: **12 passed**.
- capabilities: **18 passed**.
- harness compatibility: **18 passed** (including the 0.3 cold-wake route
  descriptor regression).
- `node scripts/web-routes-verify.mjs`: PASS.

Live wake evidence on 0.8.0: the `wake-smoke` member completed its first task
(`INITIAL_OK`); before the fix a follow-up message was stored as
`delivered via mailbox` and the member never resumed. After the fix the same
operation returned `delivered via wake`, and the member replied `WAKE_OK`.

An end-to-end live smoke team on the first 0.3 build (`0.7.0`) spawned one
member, had it claim a task, reply `OK`, and deliver the completed result.
That test also exposed the `drainDescendants` root-closing behavior above;
the targeted dispose/interrupt fix is covered by a dedicated compatibility
regression. The session used for that smoke test was already closed to new
admission by the earlier build, so it needs a fresh conversation or a Web
process restart before creating another team; a new session has a fresh
subagent tree.

## Earlier claim corrected

The earlier 0.6.2 documentation correction (actual host then `0.2.2-rc.4`,
not `0.3.2-rc.2`) remains valid as history. The `0.3.0-rc.2` target in this
record is the real installed npm release and was validated against the
running global host, not inferred from a README.
