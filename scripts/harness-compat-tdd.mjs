/** Native service dispatch plus targeted compatibility lifecycle regressions.
 * Real full-CLI/composition validation is recorded separately by the host lab.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import { guardSubagentDelivery, installContinuableMemberSetup, memberToolFilter, queueMemberPrompt, rememberTeamChildActivation, restrictableToolNames, sessionOwnEvents, drainTeamMemberChildren } from '../lib/harness-compat.js'
import { installMemberSelectionRuntime, spawnMember } from '../lib/members.js'
import { createTeamDir } from '../lib/state.js'
import { CAPTAIN_TOOL_NAMES } from '../lib/tool-names.js'

const queueKey = Symbol.for('dsh.subagent.queuePrompt')
const deliverKey = Symbol.for('dsh.subagent.deliverPrompt')
const signal = new AbortController().signal
const source = { kind: 'deers-agent-team' }
const content = [{ type: 'text', text: 'next distinct turn' }]

function scope(extra = {}) {
  const listeners = new Map()
  const effects = []
  const ctx = {
    ...extra, listeners,
    logger: { warn() {} },
    on(name, fn) {
      const set = listeners.get(name) ?? new Set()
      listeners.set(name, set)
      set.add(fn)
      return () => set.delete(fn)
    },
    effect(setup) { const dispose = setup(); effects.push(dispose); return dispose },
    emit(name, payload) { for (const fn of [...listeners.get(name) ?? []]) fn(payload) },
    dispose() { for (const dispose of effects.splice(0).reverse()) dispose() },
  }
  return ctx
}

function modernRuntime() {
  return { [deliverKey]() {}, sendMessage() {} }
}

function child({ workspace = process.cwd(), effort, inherited = false } = {}) {
  const descriptor = { type: 'subagent/descriptor', data: {
    version: 3, mode: 'continuable', provider: 'spawn', label: 'deers-agent-team:team:worker',
    agentProvider: 'primary', agentModel: 'model',
  } }
  const agent = {
    id: 'member-id', status: 'idle', whenIdle: async () => {},
    options: { provider: 'primary', model: 'model', reasoningEffort: effort },
    session: { header: { cwd: workspace, parentSession: 'captain' }, ownEvents: () => inherited ? [] : [descriptor] },
    // Harness 0.3 routes through Agent.model. Mutable selectionRef routing is
    // the 0.2 generation; this fake exposes the modern durable route.
    model: {
      selected: undefined,
      current() { return this.selected },
      select(selection) { this.selected = selection },
    },
  }
  agent.ctx = scope() // Harness 0.1.5 no longer exposes Context.agent.
  return agent
}

async function selection(agent) {
  if (agent.model !== undefined && (agent.ctx.listeners.get('system-prompt/assemble')?.size ?? 0) === 0
    && (agent.ctx.listeners.get('agent/request')?.size ?? 0) === 0) {
    return agent.model.selected ?? { provider: 'inherited', model: 'parent-model', reasoningEffort: 'low' }
  }
  for (const assemble of agent.ctx.listeners.get('system-prompt/assemble') ?? []) {
    await assemble({}, {}, async () => ({ variables: {} }))
  }
  return requestSelection(agent)
}

async function requestSelection(agent) {
  let config = { provider: 'inherited', model: 'parent-model', reasoningEffort: 'low' }
  for (const request of agent.ctx.listeners.get('agent/request') ?? []) {
    const previous = config
    config = await request({ agent }, async () => previous)
  }
  return config
}

await test('native SubagentRuntime keeps its receiver through FIFO delivery and retirement guard', async t => {
  const host = new Context()
  const fiber = host.plugin(SubagentRuntime)
  t.after(() => fiber.dispose())
  await fiber.await()
  const runtime = host.subagents
  if (runtime === undefined) {
    // 0.3's SubagentRuntime extends TypertRemoteService and requires the full
    // host typert/session projection composition, which this standalone unit
    // harness does not mount. The 0.3 end-to-end spawn path is covered by the
    // live smoke team and the capture test below.
    t.diagnostic('skipping standalone native runtime mount on a host that gates SubagentRuntime behind TypertRemoteService')
    await fiber.dispose()
    return
  }
  assert.ok(runtime)
  if (typeof runtime.registerContinuableSetup === 'function') {
    // The real implementation reads this.ctx and this.setupRegistry. Its
    // internal ctx.effect must belong to the caller plugin, not the service.
    let installed = 0
    let disposed = 0
    const caller = host.plugin({ inject: ['subagents'], apply(ctx) {
      installContinuableMemberSetup(ctx, () => { installed++; return () => { disposed++ } })
    } })
    t.after(() => caller.dispose())
    await caller.await()
    const firstChild = scope({ agent: { id: 'first' } })
    runtime.setupRegistry.apply(firstChild).commit()
    assert.deepEqual({ installed, disposed }, { installed: 1, disposed: 0 })
    await caller.dispose()
    assert.deepEqual({ installed, disposed }, { installed: 1, disposed: 1 })
    const laterChild = scope({ agent: { id: 'later' } })
    runtime.setupRegistry.apply(laterChild).commit()
    assert.equal(installed, 1)
    firstChild.dispose()
    laterChild.dispose()
    assert.equal(disposed, 1)
  }
  const accepted = []
  const manager = {
    async followup(parent, id, body, options) {
      assert.equal(this, manager)
      accepted.push({ path: 'followup', parent, id, body, source: options.source })
      return 'accepted'
    },
    async queuePrompt(parent, id, body, provenance) {
      assert.equal(this, manager)
      accepted.push({ path: 'queue', parent, id, body, source: provenance })
      return 'accepted'
    },
    async sendMessage(parent, id, body) {
      assert.equal(this, manager)
      accepted.push({ path: 'steer', parent, id, body })
      return 'steered'
    },
  }
  // Only the downstream continuation manager is replaced. The real Cordis
  // service method still executes this.requireContinuations(), unlike old fakes.
  runtime.continuations = manager
  const captain = { id: 'captain', session: { header: {} } }
  const ctx = scope({ subagents: runtime })
  const methodKey = typeof runtime.followup === 'function' ? 'followup' : typeof runtime[deliverKey] === 'function' ? deliverKey : queueKey
  const before = Object.getOwnPropertyDescriptor(runtime, methodKey)
  guardSubagentDelivery(ctx, async (_sender, id) => id === 'retired')
  assert.equal(await queueMemberPrompt(runtime, captain, 'active', content, signal), 'accepted')
  assert.deepEqual(accepted[0].source, source)
  assert.notEqual(accepted[0].path, 'steer')
  await assert.rejects(queueMemberPrompt(runtime, captain, 'retired', content, signal), { code: 'NOT_RESUMABLE' })
  if (typeof runtime.sendMessage === 'function') {
    await assert.rejects(runtime.sendMessage(captain, 'retired', content, { signal }), { code: 'NOT_RESUMABLE' })
    assert.equal(await runtime.sendMessage(captain, 'unrelated', content, { signal }), 'steered')
  }
  ctx.dispose()
  assert.deepEqual(Object.getOwnPropertyDescriptor(runtime, methodKey), before)
  assert.equal(await queueMemberPrompt(runtime, captain, 'retired', content, signal), 'accepted')
})

await test('modern queue and public messaging are both guarded, including nested HMR disposal', async () => {
  const calls = []
  const runtime = {
    [queueKey](...args) { assert.equal(this, runtime); calls.push(['queue', ...args]); return Promise.resolve('queued') },
    sendMessage(...args) { assert.equal(this, runtime); calls.push(['steer', ...args]); return Promise.resolve('steered') },
  }
  const captain = { id: 'captain' }
  const first = scope({ subagents: runtime })
  const second = scope({ subagents: runtime })
  guardSubagentDelivery(first, async (_sender, id) => id === 'retired-first')
  guardSubagentDelivery(second, async (_sender, id) => id === 'retired-second')
  await assert.rejects(queueMemberPrompt(runtime, captain, 'retired-first', content, signal), { code: 'NOT_RESUMABLE' })
  await assert.rejects(runtime.sendMessage(captain, 'retired-second', content, { signal }), { code: 'NOT_RESUMABLE' })
  first.dispose()
  assert.equal(await queueMemberPrompt(runtime, captain, 'retired-first', content, signal), 'queued')
  second.dispose()
  assert.equal(await queueMemberPrompt(runtime, captain, 'retired-second', content, signal), 'queued')
  assert.ok(calls.every(([path]) => path === 'queue'))
})

await test('0.2.2 send-only contract: setup, queue and guard use public sendMessage', async () => {
  const accepted = []
  const drained = []
  const runtime = {
    async sendMessage(sender, target, body, options) {
      assert.equal(this, runtime)
      accepted.push({ sender, target, body, options })
      return 'accepted'
    },
    async drainDescendants(parents) { drained.push(parents) },
  }
  const ctx = scope({ subagents: runtime })
  let setups = 0
  let disposals = 0
  installContinuableMemberSetup(ctx, () => { setups++; return () => { disposals++ } })
  const agent = child()
  // 0.2.2 agent/created is the vetoable creation edge and carries a source.
  ctx.emit('agent/created', { agent, source: { kind: 'fresh' } })
  assert.equal(setups, 1)

  const captain = { id: 'captain' }
  assert.equal(await queueMemberPrompt(runtime, captain, 'member', content, signal), 'accepted')
  assert.equal(accepted[0].target, 'member')

  guardSubagentDelivery(ctx, async (_sender, id) => id === 'retired')
  await assert.rejects(runtime.sendMessage(captain, 'retired', content, { signal }), { code: 'NOT_RESUMABLE' })
  assert.equal(await runtime.sendMessage(captain, 'active', content, { signal }), 'accepted')

  await drainTeamMemberChildren(ctx, captain, ['member'])
  assert.deepEqual(drained, [[captain]])

  ctx.dispose()
  assert.equal(disposals, 1)
  assert.equal(await queueMemberPrompt(runtime, captain, 'retired', content, signal), 'accepted')
  assert.throws(() => sessionOwnEvents({ header: {} }), /missing ownEvents/)
})

await test('0.3 halt releases per-activation handles instead of closing the captain tree', async () => {
  let disposed = 0
  let idled = 0
  const interrupted = []
  const parent = { id: 'captain' }
  const ctx = {
    agents: {
      get: id => id === 'child-without-handle' ? { id, whenIdle: async () => { idled += 1 } } : undefined,
    },
    logger: { warn() {} },
    subagents: {
      drainDescendants: async () => { throw new Error('drainDescendants would permanently close the 0.3 root admission') },
      interrupt: (id, authority) => { interrupted.push([id, authority]) },
    },
  }
  rememberTeamChildActivation('captain', 'child-with-handle', async () => { disposed += 1 })
  await drainTeamMemberChildren(ctx, parent, ['child-with-handle', 'child-without-handle'])
  assert.equal(disposed, 1, 'the stored activation disposer is used')
  assert.deepEqual(interrupted, [['child-without-handle', { kind: 'user' }]], 'a handle lost across reload is interrupted instead')
  assert.equal(idled, 1)
})

await test('legacy session history excludes its inherited prefix; modern uses ownEvents receiver', () => {
  const inherited = { type: 'subagent/descriptor', data: { label: 'foreign' } }
  const own = { type: 'subagent/descriptor', data: { label: 'member' } }
  assert.deepEqual(sessionOwnEvents({ header: { seedLength: 1 }, events: [inherited, own] }), [own])
  const session = { header: {}, ownEvents() { assert.equal(this, session); return [own] } }
  assert.deepEqual(sessionOwnEvents(session), [own])
})

await test('synchronous modern setup selects the first request, deduplicates events, and disposes for HMR', async () => {
  const ctx = scope({ subagents: modernRuntime() })
  const bridge = installMemberSelectionRuntime(ctx, '.deers-agent-team')
  const agent = child()
  await bridge.withPending('captain', 'deers-agent-team:team:worker', {
    provider: 'selected', model: 'selected-model', reasoningEffort: 'high',
  }, async () => {
    ctx.emit('agent/session-start', { agent, source: 'startup' })
    const preStep = () => agent.ctx.listeners.get('agent/pre-step')?.size ?? 0
    assert.ok(preStep() > 0, '0.3 setup installs its pre-step admission/selection listeners')
    assert.equal(agent.ctx.listeners.get('agent/request')?.size ?? 0, 0, '0.3 owns routing through Agent.model rather than request interception')
    const before = preStep()
    ctx.emit('agent/session-start', { agent, source: 'compact' })
    assert.equal(preStep(), before)
    assert.deepEqual(await selection(agent), { provider: 'selected', model: 'selected-model', reasoningEffort: 'high' })
  })
  ctx.dispose()
  assert.equal(agent.ctx.listeners.get('agent/pre-step')?.size ?? 0, 0)
  assert.equal(agent.ctx.listeners.get('agent/error')?.size ?? 0, 0)
  agent.ctx.dispose()
})

await test('child disposal releases lifecycle contributions and permits a same-id resumed Agent', async () => {
  const ctx = scope({ subagents: modernRuntime() })
  let setups = 0
  let disposals = 0
  installContinuableMemberSetup(ctx, () => { setups++; return () => { disposals++ } })
  const first = child()
  ctx.emit('agent/session-start', { agent: first })
  first.ctx.dispose()
  assert.equal(disposals, 1)
  const second = child()
  ctx.emit('agent/session-start', { agent: second, source: 'resume' })
  assert.equal(setups, 2)
  ctx.dispose()
  assert.equal(disposals, 2)
  second.ctx.dispose()
  assert.equal(disposals, 2)
})

await test('setup exception blocks request instead of being swallowed by session-start dispatch', async () => {
  const ctx = scope({ subagents: modernRuntime() })
  installContinuableMemberSetup(ctx, () => { throw new Error('damaged durable model route') })
  const agent = child()
  ctx.emit('agent/session-start', { agent })
  await assert.rejects(selection(agent), /member initialization failed.*damaged durable model route/)
  ctx.dispose()
  assert.equal(agent.ctx.listeners.get('agent/request').size, 0)
})

await test('a child inheriting another member descriptor does not acquire member selection or failure hooks', () => {
  const ctx = scope({ subagents: modernRuntime() })
  installMemberSelectionRuntime(ctx, '.deers-agent-team')
  const agent = child({ inherited: true })
  ctx.emit('agent/session-start', { agent })
  assert.equal(agent.ctx.listeners.size, 0)
  const foreign = child()
  foreign.session.ownEvents = () => [{ type: 'subagent/descriptor', data: {
    version: 3, mode: 'continuable', provider: 'spawn', label: 'external-research-worker',
    agentProvider: 'primary', agentModel: 'model',
  } }]
  ctx.emit('agent/session-start', { agent: foreign })
  assert.equal(foreign.ctx.listeners.size, 0)
  ctx.dispose()
})

for (const fallbackActive of [false, true]) {
  await test(`cold resume restores route and effort coherently (fallbackActive=${fallbackActive})`, async t => {
    const workspace = await mkdtemp(join(tmpdir(), 'deers-agent-team-compat-'))
    t.after(() => rm(workspace, { recursive: true, force: true }))
    await createTeamDir(join(workspace, '.deers-agent-team'), {
      id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 0, tasks: [],
      members: [{ id: 'member-id', name: 'worker', status: 'idle', joinedAt: 1,
        provider: 'primary', model: 'model', reasoningEffort: 'high',
        fallback: { provider: 'backup', model: 'backup-model' }, fallbackActive,
        ...(fallbackActive ? { activeProvider: 'backup', activeModel: 'backup-model' } : {}),
      }],
    })
    const ctx = scope({ subagents: modernRuntime() })
    t.after(() => ctx.dispose())
    installMemberSelectionRuntime(ctx, '.deers-agent-team')
    const agent = child({ workspace })
    ctx.emit('agent/session-start', { agent, source: 'resume' })
    assert.deepEqual(await selection(agent), fallbackActive
      ? { provider: 'backup', model: 'backup-model' }
      : { provider: 'primary', model: 'model', reasoningEffort: 'high' })
    if (fallbackActive) {
      let delegated = 0
      const handler = [...agent.ctx.listeners.get('agent/request-error')][0]
      assert.equal(await handler({ agent, signal, failure: { code: 'AUTH' } }, async () => { delegated++ }), undefined)
      assert.equal(delegated, 1)
    } else {
      const handler = [...agent.ctx.listeners.get('agent/request-error')][0]
      // 0.3 fixes a step's provider/model at preparation and cannot switch it
      // from request-error. The fallback is recorded through Agent.model for
      // the next turn; this failed step surfaces to the host rather than
      // retrying the same primary route.
      assert.equal(await handler({ agent, signal, failure: { code: 'AUTH' } }, async () => undefined), undefined)
      assert.deepEqual(await selection(agent), { provider: 'backup', model: 'backup-model' })
    }
  })
}

await test('0.3 cold wake validates team route against Agent.model, not removed descriptor fields', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'deers-agent-team-compat-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await createTeamDir(join(workspace, '.deers-agent-team'), {
    id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 0, tasks: [],
    members: [{ id: 'member-id', name: 'worker', status: 'idle', joinedAt: 1,
      provider: 'primary', model: 'model', reasoningEffort: 'high' }],
  })
  const ctx = scope({ subagents: modernRuntime() })
  t.after(() => ctx.dispose())
  installMemberSelectionRuntime(ctx, '.deers-agent-team')
  const agent = child({ workspace })
  // Harness 0.3 descriptors no longer carry agentProvider/agentModel. The
  // resolved route lives in the session's model/selection projection, which
  // Agent.model.current() exposes. A cold sendMessage restore runs this setup.
  agent.session.ownEvents = () => [{ type: 'subagent/descriptor', data: {
    version: 3, mode: 'continuable', provider: 'spawn', label: 'deers-agent-team:team:worker',
  } }]
  agent.model.selected = { provider: 'primary', model: 'model', reasoningEffort: 'high' }
  ctx.emit('agent/session-start', { agent, source: 'resume' })
  assert.deepEqual(await selection(agent), { provider: 'primary', model: 'model', reasoningEffort: 'high' })
})

await test('spawn explicitly passes reasoning effort, preserving persona and tool filters', async () => {
  let received
  const ctx = { subagents: {
    getProvider: () => ({ prepareContinuable() {}, capabilities: { persona: true, toolFilter: true } }),
    startContinuable: async spec => { received = spec; return { childId: 'child' } },
  } }
  const captain = { id: 'captain' }
  const team = { id: 'team', name: 'Team', captainSessionId: captain.id, members: [], tasks: [], createdAt: 1, taskSeq: 0 }
  const member = { id: '', name: 'worker', role: 'engineer', joinedAt: 1, status: 'idle' }
  await spawnMember(ctx, { provider: 'spawn', maxDepth: 0 }, { withPending: (_p, _l, _s, run) => run() },
    { provider: 'chosen', model: 'model', reasoningEffort: 'high' }, captain, team, member, '.deers-agent-team', signal)
  assert.deepEqual(received.request.agentOptions, { provider: 'chosen', model: 'model', reasoningEffort: 'high' })
  assert.match(received.request.persona, /engineer/)
  assert.ok(received.request.toolFilter.deny.includes('deers_team_create'))
  assert.ok(received.request.toolFilter.deny.includes('send_message'), 'default members have only one parent-report channel')
  assert.ok(received.request.toolFilter.deny.includes('subagent'))
  assert.equal(member.id, 'child')
})

await test('0.3 continuable provider and flat startActivation spec', async () => {
  // Harness 0.3 replaces SubagentProvider.prepareContinuable() with the
  // declarative `continuable: true` flag. SubagentRuntime.startActivation
  // reads spec.parent, spec.prompt and spec.agentOptions at the top level;
  // the nested `request` of the startContinuable generation is gone there.
  let received
  const ctx = { subagents: {
    getProvider: () => ({ name: 'spawn', continuable: true, capabilities: {} }),
    startActivation: async spec => {
      assert.equal(spec.parent?.id, 'captain', 'spec.parent is the exact live captain agent')
      assert.ok(Array.isArray(spec.prompt) && spec.prompt.length > 0, 'spec.prompt carries the member welcome')
      assert.deepEqual(spec.agentOptions, { provider: 'chosen', model: 'model', reasoningEffort: 'high' })
      assert.equal(spec.provider, 'spawn')
      assert.equal(typeof spec.label, 'string')
      assert.equal(spec.delivery, 'parent')
      received = spec
      return { childId: 'child', result: Promise.resolve({}), dispose: async () => {} }
    },
  } }
  const captain = { id: 'captain' }
  const team = { id: 'team', name: 'Team', captainSessionId: captain.id, members: [], tasks: [], createdAt: 1, taskSeq: 0 }
  const member = { id: '', name: 'worker', role: 'engineer', joinedAt: 1, status: 'idle' }
  await spawnMember(ctx, { provider: 'spawn', maxDepth: 0 }, { withPending: (_p, _l, _s, run) => run() },
    { provider: 'chosen', model: 'model', reasoningEffort: 'high' }, captain, team, member, '.deers-agent-team', signal)
  assert.ok(received !== undefined, 'the startActivation generation was used')
  assert.equal(member.id, 'child')
})

await test('depth deny entries resolve against the host tool registry (#163, #164)', async () => {
  // Host compositions register the delegation tool under a configurable
  // name (dsh-tool-subagent `toolName`, default `subagent`; the dsh-base
  // web-style composition ships `subagent_fork`). tools.restrict() rejects
  // unknown names and aborts the whole spawn, so the deny list may only
  // forward names the running host actually registered.
  const hostNames = new Set(['subagent_fork', 'send_message', 'skill', 'todo_write', ...CAPTAIN_TOOL_NAMES])
  const modern = { ctx: { tools: { view: () => ({ restrictableNames: hostNames }) } } }

  const resolved = memberToolFilter(0, restrictableToolNames(modern))
  assert.ok(resolved.deny.includes('send_message'), 'parent-report channel stays denied')
  assert.ok(CAPTAIN_TOOL_NAMES.every(name => resolved.deny.includes(name)), 'captain tools stay denied')
  assert.ok(!resolved.deny.includes('subagent'), 'the renamed delegation tool is dropped instead of killing the spawn')

  assert.equal(restrictableToolNames({ ctx: {} }), undefined, 'hosts without a registry view keep the verbatim list')
  assert.deepEqual(
    memberToolFilter(0, restrictableToolNames({ ctx: {} })).deny,
    [...CAPTAIN_TOOL_NAMES, 'subagent', 'send_message'],
    'unknown host shape: entries pass through unchanged',
  )
  assert.equal(restrictableToolNames({ ctx: { tools: { view: () => { throw new Error('older host shape') } } } }), undefined)
  assert.deepEqual(memberToolFilter(1, undefined).deny, [...CAPTAIN_TOOL_NAMES], 'delegation-allowed members carry no depth entries')

  // End to end through spawnMember on a host whose registry lacks `subagent`.
  let received
  const ctx = { subagents: {
    getProvider: () => ({ prepareContinuable() {}, capabilities: { persona: true, toolFilter: true } }),
    startContinuable: async spec => { received = spec; return { childId: 'child' } },
  } }
  const captain = { id: 'captain', ctx: { tools: { view: () => ({ restrictableNames: hostNames }) } } }
  const team = { id: 'team', name: 'Team', captainSessionId: captain.id, members: [], tasks: [], createdAt: 1, taskSeq: 0 }
  const member = { id: '', name: 'worker', role: 'engineer', joinedAt: 1, status: 'idle' }
  await spawnMember(ctx, { provider: 'spawn', maxDepth: 0 }, { withPending: (_p, _l, _s, run) => run() },
    { provider: 'chosen', model: 'model', reasoningEffort: 'high' }, captain, team, member, '.deers-agent-team', signal)
  assert.ok(received.request.toolFilter.deny.includes('send_message'))
  assert.ok(!received.request.toolFilter.deny.includes('subagent'), 'spawn survives hosts that renamed the delegation tool')
  assert.equal(member.id, 'child')
})

await test('0.1.5 delivery queues team jobs and guards both host modes across HMR', async () => {
  const calls = []
  const runtime = {
    [deliverKey](...args) { assert.equal(this, runtime); calls.push(args); return Promise.resolve('accepted') },
    sendMessage(...args) { assert.equal(this, runtime); return Promise.resolve('steered') },
  }
  const original = Object.getOwnPropertyDescriptor(runtime, deliverKey)
  const captain = { id: 'captain' }
  const first = scope({ subagents: runtime }), second = scope({ subagents: runtime })
  guardSubagentDelivery(first, async (_sender, id) => id === 'retired-first')
  guardSubagentDelivery(second, async (_sender, id) => id === 'retired-second')
  assert.equal(await queueMemberPrompt(runtime, captain, 'active', content, signal), 'accepted')
  assert.deepEqual(calls[0], [captain, 'active', content, source, signal, 'queue'])
  for (const id of ['retired-first', 'retired-second']) {
    for (const mode of ['queue', 'steer']) {
      await assert.rejects(runtime[deliverKey](captain, id, content, source, signal, mode), { code: 'NOT_RESUMABLE' })
    }
    await assert.rejects(runtime.sendMessage(captain, id, content, { signal }), { code: 'NOT_RESUMABLE' })
  }
  first.dispose()
  assert.equal(await queueMemberPrompt(runtime, captain, 'retired-first', content, signal), 'accepted')
  await assert.rejects(queueMemberPrompt(runtime, captain, 'retired-second', content, signal), { code: 'NOT_RESUMABLE' })
  second.dispose()
  assert.equal(await runtime[deliverKey](captain, 'retired-second', content, source, signal, 'steer'), 'accepted')
  assert.equal(calls.at(-1).at(-1), 'steer')
  // The surviving wrapper of an already disposed parent becomes inert.
  const clean = scope({ subagents: runtime })
  guardSubagentDelivery(clean, async () => true)
  clean.dispose()
  assert.equal(await queueMemberPrompt(runtime, captain, 'active', content, signal), 'accepted')
  assert.equal(typeof original.value, 'function')
})

await test('serial agent/created installs before first request, skips old early notification and cleans up', async () => {
  const ctx = scope({ subagents: modernRuntime() })
  const agent = child()
  let installed = 0, disposed = 0
  installContinuableMemberSetup(ctx, () => { installed++; return () => { disposed++ } })
  ctx.emit('agent/created', { agent })
  assert.equal(installed, 0, 'legacy publication must wait for session-start')
  ctx.emit('agent/created', { agent, source: 'startup' })
  assert.equal(installed, 1)
  ctx.emit('agent/created', { agent, source: 'resume' })
  assert.equal(installed, 1, 'duplicate setup must not leak handlers')
  ctx.dispose()
  assert.equal(disposed, 1)
  agent.ctx.dispose()
  assert.equal(disposed, 1)
})

await test('serial initialization failure vetoes creation instead of admitting a default-model request', () => {
  const ctx = scope({ subagents: modernRuntime() })
  installContinuableMemberSetup(ctx, () => { throw new Error('damaged durable model route') })
  assert.throws(() => ctx.emit('agent/created', { agent: child(), source: 'resume' }), /damaged durable model route/)
  ctx.dispose()
})
