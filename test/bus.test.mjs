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
