import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { AuditLogger } from '../dsh-hunyi/src/audit.js'
import { createGate } from '../dsh-hunyi/src/gate.js'

function makeGate(overrides = {}) {
  const entries = []
  const tracker = new Map()
  const whitelistCalls = []
  const whitelist = overrides.whitelist || {
    async classify(name) {
      whitelistCalls.push(name)
      if (name === 'mcp__mempalace__mempalace_search') {
        return { readOnly: true, policy: 'readonly', version: 'v1' }
      }
      if (name === 'mcp__mempalace__mempalace_load_tools') {
        return { readOnly: true, policy: 'readonly', version: 'v1' }
      }
      return { readOnly: false, policy: 'write', version: 'v1' }
    },
  }
  const audit = overrides.audit === undefined
    ? { append(entry) { entries.push(entry) } }
    : overrides.audit
  const gate = createGate({
    prefix: 'mcp__mempalace__',
    gateEnabled: overrides.gateEnabled,
    whitelist,
    audit,
    logger: { warn() {}, error() {} },
    now: overrides.now,
    approvalAvailable: overrides.approvalAvailable,
  })
  return { gate, entries, tracker, whitelistCalls }
}

test('非 MemPalace 工具直接透传，不审计', async () => {
  const { gate, entries, whitelistCalls } = makeGate()
  const decision = await gate.preExecute(
    { callId: 'c1', name: 'bash', arguments: {} },
    async () => ({ kind: 'allow' }),
  )
  assert.deepEqual(decision, { kind: 'allow' })
  gate.observeResult({ callId: 'c1', name: 'bash' }, { isError: false })
  assert.equal(entries.length, 0)
  assert.equal(whitelistCalls.length, 0)
})

test('只读工具放行并写入只读审计元数据', async () => {
  let tick = 1000
  const { gate, entries } = makeGate({ now: () => (tick += 5) })
  const exec = {
    callId: 'c2',
    name: 'mcp__mempalace__mempalace_search',
    arguments: { query: '很私人的搜索词', wing: 'wing_hunyi', room: 'core' },
    agent: { id: 'session-1' },
  }
  const decision = await gate.preExecute(exec, async () => ({ kind: 'allow' }))
  assert.deepEqual(decision, { kind: 'allow' })
  gate.observeResult(exec, { isError: false })
  assert.equal(entries.length, 1)
  const entry = entries[0]
  assert.equal(entry.kind, 'read')
  assert.equal(entry.gate, 'allow')
  assert.equal(entry.policy, 'readonly')
  assert.equal(entry.result, 'ok')
  assert.equal(entry.session, 'session-1')
  assert.equal(entry.tool, exec.name)
  assert.equal(entry.target, 'wing:wing_hunyi/room:core')
  assert.equal(entry.whitelistVersion, 'v1')
  assert.ok(!JSON.stringify(entry).includes('很私人的搜索词'))
  assert.ok(entry.durationMs >= 0)
})

test('写入工具返回 ask，不泄露参数正文', async () => {
  const { gate, entries } = makeGate()
  const secretBody = '这是不应该进入审计的正文'
  const exec = {
    callId: 'c3',
    name: 'mcp__mempalace__mempalace_update_drawer',
    arguments: { drawer_id: 'drawer_abc', content: secretBody },
    agent: { id: 'session-2' },
  }
  const decision = await gate.preExecute(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'ask')
  assert.match(decision.reason, /hunyi gate/)
  assert.match(decision.reason, /drawer:drawer_abc/)
  assert.ok(!decision.reason.includes(secretBody))
  assert.ok(!JSON.stringify(decision.displayReason).includes(secretBody))
  gate.observeResult(exec, { isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].kind, 'write')
  assert.equal(entries[0].gate, 'ask')
  assert.equal(entries[0].result, 'denied')
  assert.equal(entries[0].errorCode, 'APPROVAL_REJECTED')
  assert.equal(entries[0].target, 'drawer:drawer_abc')
  assert.ok(!JSON.stringify(entries[0]).includes(secretBody))
})

test('下游已有的 deny / cancel 不被覆盖', async () => {
  for (const kind of ['deny', 'cancel']) {
    const { gate, entries } = makeGate()
    const exec = {
      callId: `c-${kind}`,
      name: 'mcp__mempalace__mempalace_add_drawer',
      arguments: { wing: 'wing_hunyi', room: 'core', source_file: 'hunyi/projects', content: 'x' },
    }
    const downstream = kind === 'deny' ? { kind: 'deny', reason: 'host policy' } : { kind: 'cancel' }
    const decision = await gate.preExecute(exec, async () => downstream)
    assert.deepEqual(decision, downstream)
    gate.observeResult(exec, { isError: true, error: { info: { code: 'ABORTED_BEFORE_DISPATCH' } } })
    assert.equal(entries[0].gate, kind)
    assert.equal(entries[0].result, 'cancelled')
  }
})

test('白名单不可用时 fail-closed 返回 ask', async () => {
  const { gate, entries } = makeGate({
    whitelist: {
      async classify() {
        return { readOnly: false, policy: 'fail-closed', version: null }
      },
    },
  })
  const exec = { callId: 'c4', name: 'mcp__mempalace__mempalace_status', arguments: {} }
  const decision = await gate.preExecute(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'ask')
  gate.observeResult(exec, { isError: false })
  assert.equal(entries[0].policy, 'fail-closed')
  assert.equal(entries[0].gate, 'ask')
})

test('load_tools 永远只读放行', async () => {
  const { gate, entries } = makeGate()
  const exec = { callId: 'c5', name: 'mcp__mempalace__mempalace_load_tools', arguments: { names: ['x'] } }
  const decision = await gate.preExecute(exec, async () => ({ kind: 'allow' }))
  assert.deepEqual(decision, { kind: 'allow' })
  gate.observeResult(exec, { isError: false })
  assert.equal(entries[0].kind, 'read')
})

test('gate 关闭时仍可审计但不再拦截', async () => {
  const { gate, entries } = makeGate({ gateEnabled: false })
  const exec = {
    callId: 'c6',
    name: 'mcp__mempalace__mempalace_add_drawer',
    arguments: { wing: 'wing_hunyi', source_file: 'hunyi/projects', content: 'x' },
  }
  const decision = await gate.preExecute(exec, async () => ({ kind: 'allow' }))
  assert.deepEqual(decision, { kind: 'allow' })
  gate.observeResult(exec, { isError: false })
  assert.equal(entries[0].kind, 'write')
  assert.equal(entries[0].gate, 'allow')
})

test('无审批服务时写操作返回 deny 并记录审计状态', async () => {
  const { gate, entries } = makeGate({ approvalAvailable: false })
  const exec = {
    callId: 'c-deny',
    name: 'mcp__mempalace__mempalace_update_drawer',
    arguments: { drawer_id: 'drawer_1', content: 'secret' },
  }
  const decision = await gate.preExecute(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /no approval service available/)
  assert.ok(!decision.reason.includes('secret'))
  gate.observeResult(exec, { isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } })
  assert.equal(entries[0].gate, 'deny')
  assert.equal(entries[0].result, 'denied')
})

test('下游 deny/cancel 的 MemPalace 调用可写入真实 AuditLogger，且不产生 audit-error marker', async () => {
  const dshHome = mkdtempSync(path.join(os.tmpdir(), 'hunyi-gate-audit-'))
  const logger = new AuditLogger({
    dshHome,
    env: {},
    now: () => new Date('2026-12-31T00:00:00.000Z'),
    logger: { error() {} },
  })
  const gate = createGate({
    prefix: 'mcp__mempalace__',
    whitelist: {
      async classify() {
        return { readOnly: false, policy: 'write', version: 'v1' }
      },
    },
    audit: logger,
    logger: { warn() {}, error() {} },
  })
  const exec = {
    callId: 'c-downstream',
    name: 'mcp__mempalace__mempalace_update_drawer',
    arguments: { drawer_id: 'drawer_1', content: 'secret' },
  }
  const downstream = { kind: 'deny', reason: 'host policy' }
  assert.deepEqual(await gate.preExecute(exec, async () => downstream), downstream)
  gate.observeResult(exec, { isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } })
  const file = path.join(dshHome, 'hunyi', 'logs', '2026-12.jsonl')
  assert.equal(existsSync(file), true)
  const entry = JSON.parse(readFileSync(file, 'utf8').trim())
  assert.equal(entry.kind, 'unknown')
  assert.equal(entry.gate, 'deny')
  assert.equal(entry.policy, 'downstream')
  assert.equal(entry.result, 'denied')
  assert.equal(existsSync(path.join(dshHome, 'hunyi', 'state', 'audit-error.json')), false)
})

test('下游 ask 决策被原样保留，不触发白名单或审计改写', async () => {
  const { gate, entries, whitelistCalls } = makeGate()
  const downstream = { kind: 'ask', reason: 'host asked' }
  const exec = { callId: 'c-ask', name: 'mcp__mempalace__mempalace_search', arguments: {} }
  const decision = await gate.preExecute(exec, async () => downstream)
  assert.deepEqual(decision, downstream)
  assert.equal(whitelistCalls.length, 0)
  assert.equal(entries.length, 0)
})

test('未产生 result 时 tracker 不会影响后续调用', async () => {
  const { gate, entries } = makeGate()
  const exec = { callId: 'c7', name: 'mcp__mempalace__mempalace_search', arguments: {} }
  await gate.preExecute(exec, async () => ({ kind: 'allow' }))
  assert.equal(gate.trackerSize, 1)
  gate.observeResult(exec, { isError: false })
  assert.equal(gate.trackerSize, 0)
  assert.equal(entries.length, 1)
})
