import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeConfig, DEFAULTS } from '../lib/config.js'
import { createBus } from '../lib/bus.js'

function fakeHost() {
  const calls = []
  const sessionController = {
    async prompt(request) {
      calls.push(request)
      return { accepted: true }
    },
  }
  const ctx = {
    sessionController,
    get(service) {
      return service === 'sessionController' ? sessionController : undefined
    },
  }
  return { ctx, calls }
}

test('config: defaults are applied', () => {
  const cfg = normalizeConfig()
  assert.equal(cfg.maxWorkers, DEFAULTS.maxWorkers)
  assert.equal(cfg.allowWorkerToWorker, false)
  assert.equal(cfg.annotate, true)
})

test('config: invalid values are reported together', () => {
  assert.throws(
    () => normalizeConfig({ maxWorkers: 0, rateLimitPerMinute: -1, prefix: '' }),
    (error) => {
      assert.match(error.message, /prefix must be a non-empty string/)
      assert.match(error.message, /maxWorkers must be an integer/)
      assert.match(error.message, /rateLimitPerMinute must be an integer/)
      return true
    },
  )
})

test('join: hub takes no worker slot, workers are capped', () => {
  const { ctx } = fakeHost()
  const bus = createBus(ctx, normalizeConfig({ maxWorkers: 2 }))
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'a' })
  bus.join({ id: 'w2', role: 'worker', label: 'b' })
  assert.throws(() => bus.join({ id: 'w3', role: 'worker', label: 'c' }), /Worker limit reached/)
  assert.equal(bus.roster().length, 3)
})

test('join: a second hub is refused', () => {
  const { ctx } = fakeHost()
  const bus = createBus(ctx, normalizeConfig())
  bus.join({ id: 'h1', role: 'hub', label: 'one' })
  assert.throws(() => bus.join({ id: 'h2', role: 'hub', label: 'two' }), /hub is already bound/)
})

test('send: delivers into the target inbox with prefix and annotation', async () => {
  const { ctx, calls } = fakeHost()
  const bus = createBus(ctx, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'frontend' })

  const result = await bus.send({ fromId: 'h', to: 'frontend', text: 'ship it' })

  assert.equal(result.delivered, true)
  assert.equal(result.to, 'w1')
  assert.equal(calls.length, 1)
  const request = calls[0]
  assert.equal(request.sessionId, 'w1')
  assert.equal(request.mode, 'queue')
  assert.match(request.content[0].text, /^\[bus\] main → ship it/)
  assert.match(request.content[0].text, /not from the human operator/)
  assert.ok(request.requestId)
})

test('send: worker-to-worker is refused by default', async () => {
  const { ctx } = fakeHost()
  const bus = createBus(ctx, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'a' })
  bus.join({ id: 'w2', role: 'worker', label: 'b' })
  await assert.rejects(
    () => bus.send({ fromId: 'w1', to: 'b', text: 'psst' }),
    /Worker-to-worker messaging is disabled/,
  )
})

test('send: rate limit stops a burst', async () => {
  const { ctx } = fakeHost()
  const bus = createBus(ctx, normalizeConfig({ rateLimitPerMinute: 2 }))
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'a' })
  await bus.send({ fromId: 'h', to: 'a', text: '1' })
  await bus.send({ fromId: 'h', to: 'a', text: '2' })
  await assert.rejects(() => bus.send({ fromId: 'h', to: 'a', text: '3' }), /Rate limit reached/)
})

test('send: oversize message is refused', async () => {
  const { ctx } = fakeHost()
  const bus = createBus(ctx, normalizeConfig({ maxMessageBytes: 256 }))
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'a' })
  await assert.rejects(
    () => bus.send({ fromId: 'h', to: 'a', text: 'x'.repeat(400) }),
    /Message is \d+ bytes/,
  )
})

test('send: dryRun previews without delivering', async () => {
  const { ctx, calls } = fakeHost()
  const bus = createBus(ctx, normalizeConfig({ dryRun: true }))
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'a' })
  const result = await bus.send({ fromId: 'h', to: 'a', text: 'hello' })
  assert.equal(result.delivered, false)
  assert.equal(result.dryRun, true)
  assert.equal(calls.length, 0)
})

test('send: unknown target names no joined session', async () => {
  const { ctx } = fakeHost()
  const bus = createBus(ctx, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  await assert.rejects(() => bus.send({ fromId: 'h', to: 'nope', text: 'x' }), /No joined session/)
})

test('send: a subagent-owned session is reported as unaddressable', async () => {
  const failing = {
    async prompt() {
      throw new Error('session "child-1" is owned by subagent routing')
    },
  }
  const bus = createBus(
    { get: (service) => (service === 'sessionController' ? failing : undefined) },
    normalizeConfig(),
  )
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'child-1', role: 'worker', label: 'probe' })
  await assert.rejects(
    () => bus.send({ fromId: 'h', to: 'probe', text: 'x' }),
    /Only top-level sessions can receive bus messages/,
  )
})

test('join: a duplicate label is refused because it is an address', () => {
  const { ctx } = fakeHost()
  const bus = createBus(ctx, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'fe' })
  assert.throws(() => bus.join({ id: 'w2', role: 'worker', label: 'fe' }), /already belongs to/)
  // The same session may rejoin under the label it already owns.
  assert.equal(bus.join({ id: 'w1', role: 'worker', label: 'fe' }).rejoined, true)
})

test('spawn: creates a session and bootstraps it onto the bus', async () => {
  const created = []
  const prompts = []
  const controller = {
    async create(request) {
      created.push(request)
      return { sessionId: 'new-session-1' }
    },
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
  }
  const bus = createBus(
    { get: (service) => (service === 'sessionController' ? controller : undefined) },
    normalizeConfig(),
  )
  bus.join({ id: 'h', role: 'hub', label: 'main' })

  const result = await bus.spawn({ label: '登录功能', cwd: 'D:/work' })

  assert.equal(result.sessionId, 'new-session-1')
  assert.equal(result.bootstrapped, true)
  assert.deepEqual(created, [{ cwd: 'D:/work' }])
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'new-session-1')
  assert.match(prompts[0].content[0].text, /bus_join/)
  assert.match(prompts[0].content[0].text, /登录功能/)
})

test('spawn: refused when disabled, duplicated, or over the cap', async () => {
  const controller = {
    async create() {
      return { sessionId: 's' }
    },
    async prompt() {
      return { accepted: true }
    },
  }
  const host = { get: (service) => (service === 'sessionController' ? controller : undefined) }

  const off = createBus(host, normalizeConfig({ allowSpawn: false }))
  off.join({ id: 'h', role: 'hub', label: 'main' })
  await assert.rejects(() => off.spawn({ label: 'a' }), /allowSpawn is false/)

  const bus = createBus(host, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'taken' })
  await assert.rejects(() => bus.spawn({ label: 'taken' }), /already belongs to/)

  const capped = createBus(host, normalizeConfig({ maxSpawned: 0 }))
  capped.join({ id: 'h', role: 'hub', label: 'main' })
  await assert.rejects(() => capped.spawn({ label: 'x' }), /already created 0 sessions/)
})

test('spawn: groups the new session into the hub workspace', async () => {
  const created = []
  const controller = {
    async create(request) {
      created.push(request)
      return { sessionId: 'new-1' }
    },
    async prompt() {
      return { accepted: true }
    },
  }
  const registry = { list: () => [{ id: 'ws-1', path: 'D:/work', sessionIds: ['h'] }] }
  const ctx = {
    get: (service) =>
      service === 'sessionController' ? controller : service === 'workspaceRegistry' ? registry : undefined,
  }
  const bus = createBus(ctx, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })

  // A cwd is supplied, but the hub's workspace wins: create() would otherwise
  // never attach the session and it would show up ungrouped.
  const result = await bus.spawn({ label: 't1', cwd: 'D:/elsewhere' })
  assert.deepEqual(created[0], { workspaceId: 'ws-1' })
  assert.equal(result.workspaceId, 'ws-1')
})

test('spawn: an explicit workspaceId overrides discovery', async () => {
  const created = []
  const controller = {
    async create(request) {
      created.push(request)
      return { sessionId: 'new-1' }
    },
    async prompt() {
      return { accepted: true }
    },
  }
  const registry = { list: () => [{ id: 'ws-1', path: 'D:/work', sessionIds: ['h'] }] }
  const ctx = {
    get: (service) =>
      service === 'sessionController' ? controller : service === 'workspaceRegistry' ? registry : undefined,
  }
  const bus = createBus(ctx, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })

  await bus.spawn({ label: 't1', workspaceId: 'ws-2' })
  assert.deepEqual(created[0], { workspaceId: 'ws-2' })
})

test('leave: the hub evicts a worker and frees its slot', () => {
  const { ctx } = fakeHost()
  const bus = createBus(ctx, normalizeConfig({ maxWorkers: 1 }))
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'a' })
  assert.throws(() => bus.join({ id: 'w2', role: 'worker', label: 'b' }), /Worker limit reached/)

  const evicted = bus.leave({ id: 'h', target: 'a' })
  assert.equal(evicted.removed.id, 'w1')

  // The slot is free again, which is the whole point of bus_leave.
  bus.join({ id: 'w2', role: 'worker', label: 'b' })
  assert.equal(bus.roster().filter((m) => m.role === 'worker').length, 1)
})

test('leave: a worker may only remove itself', () => {
  const { ctx } = fakeHost()
  const bus = createBus(ctx, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'a' })
  bus.join({ id: 'w2', role: 'worker', label: 'b' })

  assert.throws(() => bus.leave({ id: 'w1', target: 'b' }), /Only the hub may remove another session/)
  const self = bus.leave({ id: 'w1' })
  assert.equal(self.removed.label, 'a')
  assert.equal(bus.roster().length, 2)
})

test('send: a build without the prompt API fails loudly', async () => {
  const bus = createBus({}, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'a' })
  await assert.rejects(
    () => bus.send({ fromId: 'h', to: 'a', text: 'x' }),
    /prompt is not available/,
  )
})

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('observe: a worker turn end forwards its final answer to the hub', async () => {
  const { ctx, calls } = fakeHost()
  const bus = createBus(ctx, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'fe' })

  bus.observe('w1', { type: 'turn/start' })
  bus.observe('w1', {
    type: 'assistant/message',
    message: { content: [{ type: 'text', text: 'done: 3 files changed' }] },
  })
  bus.observe('w1', { type: 'turn/end' })
  await tick()

  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'h')
  assert.match(calls[0].content[0].text, /done: 3 files changed/)
  assert.equal(bus.diagnostics().observed.forwarded, 1)
})

test('observe: the hub own turns are never forwarded', async () => {
  const { ctx, calls } = fakeHost()
  const bus = createBus(ctx, normalizeConfig())
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'fe' })

  bus.observe('h', { type: 'assistant/message', message: { content: [{ type: 'text', text: 'x' }] } })
  bus.observe('h', { type: 'turn/end' })
  await tick()

  assert.equal(calls.length, 0)
})

test('recall: removes only messages this bus sent, never a typed one', async () => {
  const prompts = []
  const removed = []
  const controller = {
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
    async projections() {
      return {
        values: {
          inbox: {
            nextTurn: [
              { id: 'm1', source: { kind: 'user', rpcId: prompts[0].requestId } },
              { id: 'm2', source: { kind: 'user', rpcId: 'typed-by-human' } },
            ],
          },
        },
      }
    },
    async updateQueue(request) {
      removed.push(request.itemId)
      return { accepted: true }
    },
  }
  const bus = createBus(
    { get: (service) => (service === 'sessionController' ? controller : undefined) },
    normalizeConfig(),
  )
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'fe' })
  await bus.send({ fromId: 'h', to: 'fe', text: 'first' })

  const result = await bus.recall({ to: 'fe' })
  assert.equal(result.removed, 1)
  assert.deepEqual(removed, ['m1'])
})

test('coalesce: consecutive sends merge into one message when enabled', async () => {
  const prompts = []
  const controller = {
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
  }
  const bus = createBus(
    { get: (service) => (service === 'sessionController' ? controller : undefined) },
    normalizeConfig({ coalesceWindowMs: 20 }),
  )
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'fe' })

  const first = await bus.send({ fromId: 'h', to: 'fe', text: 'part one' })
  assert.equal(first.buffered, true)
  const second = await bus.send({ fromId: 'h', to: 'fe', text: 'part two' })
  assert.equal(second.pending, 2)
  assert.equal(prompts.length, 0)

  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(prompts.length, 1)
  const body = prompts[0].content[0].text
  assert.match(body, /part one/)
  assert.match(body, /part two/)
})

test('observe: unjoined sessions and autoForward=false are ignored', async () => {
  const { ctx, calls } = fakeHost()
  const bus = createBus(ctx, normalizeConfig({ autoForward: false }))
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'fe' })

  bus.observe('stranger', { type: 'turn/end' })
  bus.observe('w1', { type: 'assistant/message', message: { content: [{ type: 'text', text: 'x' }] } })
  bus.observe('w1', { type: 'turn/end' })
  await tick()

  assert.equal(calls.length, 0)
})

test('observe: a long answer is truncated to forwardMaxChars', async () => {
  const { ctx, calls } = fakeHost()
  const bus = createBus(ctx, normalizeConfig({ forwardMaxChars: 200 }))
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'fe' })

  bus.observe('w1', { type: 'assistant/message', message: { content: [{ type: 'text', text: 'y'.repeat(500) }] } })
  bus.observe('w1', { type: 'turn/end' })
  await tick()

  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /truncated at 200 chars/)
})

test('observe: a worker that reported for itself is not forwarded twice', async () => {
  const { ctx, calls } = fakeHost()
  const bus = createBus(ctx, normalizeConfig({ forwardCooldownMs: 0 }))
  bus.join({ id: 'h', role: 'hub', label: 'main' })
  bus.join({ id: 'w1', role: 'worker', label: 'fe' })

  bus.observe('w1', { type: 'turn/start' })
  // The worker calls bus_send to the hub on its own...
  await bus.send({ fromId: 'w1', to: 'main', text: 'my own report' })
  bus.observe('w1', {
    type: 'assistant/message',
    message: { content: [{ type: 'text', text: 'same content again' }] },
  })
  bus.observe('w1', { type: 'turn/end' })
  await tick()

  // ...so the automatic relay must stay quiet.
  assert.equal(calls.length, 1)
  assert.match(calls[0].content[0].text, /my own report/)
  assert.equal(bus.diagnostics().observed.skipped, 1)
})
