import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, name as pluginName, inject } from '../index.js'

function fakeHost() {
  const registered = new Map()
  const calls = []
  const ctx = {
    tools: {
      register(tool) {
        registered.set(tool.name, tool)
        return () => registered.delete(tool.name)
      },
    },
    sessionController: {
      async prompt(request) {
        calls.push(request)
        return { accepted: true }
      },
    },
    get(service) {
      return service === 'sessionController' ? this.sessionController : undefined
    },
  }
  return { ctx, registered, calls }
}

const execAs = (sessionId) => ({ session: { id: sessionId } })

async function call(tool, args, exec) {
  const result = await tool.execute(args, exec)
  return JSON.parse(result.text)
}

test('plugin: exposes a name and requires the tools service', () => {
  assert.equal(pluginName, 'agent-bus')
  assert.deepEqual(inject, ['tools'])
})

test('plugin: registers seven tools with raw JSON Schema parameters', () => {
  const { ctx, registered } = fakeHost()
  apply(ctx, {})
  assert.deepEqual([...registered.keys()].sort(), [
    'bus_diag',
    'bus_join',
    'bus_leave',
    'bus_recall',
    'bus_roster',
    'bus_send',
    'bus_spawn',
  ])
  for (const tool of registered.values()) {
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output.render, 'function')
  }
})

test('plugin: join then send reaches the session controller end to end', async () => {
  const { ctx, registered, calls } = fakeHost()
  apply(ctx, {})

  const hub = await call(registered.get('bus_join'), { role: 'hub', label: 'main' }, execAs('sess-hub'))
  assert.equal(hub.role, 'hub')
  assert.equal(hub.resolvedFrom, 'exec.session.id')

  const worker = await call(
    registered.get('bus_join'),
    { role: 'worker', label: 'frontend' },
    execAs('sess-worker'),
  )
  assert.equal(worker.id, 'sess-worker')

  const sent = await call(
    registered.get('bus_send'),
    { to: 'frontend', text: 'ship it' },
    execAs('sess-hub'),
  )
  assert.equal(sent.delivered, true)
  assert.equal(sent.to, 'sess-worker')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'sess-worker')
  assert.match(calls[0].content[0].text, /^\[bus\] main → ship it/)

  const roster = await call(registered.get('bus_roster'), {}, execAs('sess-hub'))
  assert.equal(roster.members.length, 2)
})

test('plugin: diag reports the prompt API and the resolved id source', async () => {
  const { ctx, registered } = fakeHost()
  apply(ctx, {})
  const diag = await call(registered.get('bus_diag'), {}, execAs('sess-hub'))
  assert.equal(diag.sessionId, 'sess-hub')
  assert.equal(diag.resolvedFrom, 'exec.session.id')
  assert.equal(diag.capabilities.promptApi, true)
})

test('plugin: a failing send surfaces as a rejected tool call', async () => {
  const { ctx, registered } = fakeHost()
  apply(ctx, {})
  await call(registered.get('bus_join'), { role: 'hub', label: 'main' }, execAs('sess-hub'))
  await assert.rejects(
    () => registered.get('bus_send').execute({ to: 'ghost', text: 'x' }, execAs('sess-hub')),
    /unknown-target/,
  )
})

test('plugin: priority urgent maps to steer and normal to queue', async () => {
  const { ctx, registered, calls } = fakeHost()
  apply(ctx, {})
  await call(registered.get('bus_join'), { role: 'hub', label: 'main' }, execAs('sess-hub'))
  await call(
    registered.get('bus_join'),
    { role: 'worker', label: 'fe' },
    execAs('sess-worker'),
  )

  await call(registered.get('bus_send'), { to: 'fe', text: 'a', priority: 'urgent' }, execAs('sess-hub'))
  await call(registered.get('bus_send'), { to: 'fe', text: 'b', priority: 'normal' }, execAs('sess-hub'))
  await call(registered.get('bus_send'), { to: 'fe', text: 'c', mode: 'steer', priority: 'normal' }, execAs('sess-hub'))

  assert.deepEqual(calls.map((request) => request.mode), ['steer', 'queue', 'steer'])
})

test('plugin: a broken config fails activation', () => {
  const { ctx } = fakeHost()
  assert.throws(() => apply(ctx, { maxWorkers: 0 }), /invalid config/)
})
