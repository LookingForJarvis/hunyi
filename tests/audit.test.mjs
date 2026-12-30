import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  AuditLogger,
  auditFilePath,
  buildAuditEntry,
  classifyOutcome,
  monthKey,
} from '../dsh-hunyi/src/audit.js'
import { auditDirFromConfig, resolveDshHome } from '../dsh-hunyi/src/paths.js'

test('月份与路径计算', () => {
  const date = new Date(2026, 0, 15, 12, 0, 0)
  assert.equal(monthKey(date), '2026-01')
  assert.equal(auditFilePath('/tmp/logs', date), path.join('/tmp/logs', '2026-01.jsonl'))
})

test('DEFAULT CONFIG 风格的 audit.dir 支持 $DSH_HOME', () => {
  assert.equal(
    auditDirFromConfig('/tmp/dsh-home', '$DSH_HOME/hunyi/logs'),
    path.join('/tmp/dsh-home', 'hunyi', 'logs'),
  )
  assert.equal(
    auditDirFromConfig('/tmp/dsh-home', ''),
    path.join('/tmp/dsh-home', 'hunyi', 'logs'),
  )
})

test('审计日志按月追加且只包含元数据字段', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-'))
  const dshHome = path.join(temp, 'home')
  const now = new Date(2026, 0, 15, 12, 0, 0)
  const logger = new AuditLogger({ dshHome, now: () => now, logger: { error() {} } })

  const entry = buildAuditEntry(
    { name: 'mcp__mempalace__mempalace_update_drawer', agent: { id: 'session-x' } },
    { isError: false },
    {
      kind: 'write',
      gate: 'ask',
      policy: 'write',
      durationMs: 42.4,
      target: 'key:hunyi/projects',
      whitelistVersion: 'abc123def456',
    },
    { nowMs: now.getTime() },
  )
  assert.deepEqual(Object.keys(entry).sort(), [
    'agent',
    'durationMs',
    'gate',
    'kind',
    'policy',
    'result',
    'session',
    'target',
    'tool',
    'ts',
    'whitelistVersion',
  ])
  assert.equal(entry.agent, 'dsh')
  assert.equal(entry.session, 'session-x')
  assert.equal(entry.durationMs, 42)

  const first = logger.append(entry)
  const second = logger.append({ ...entry, tool: 'mcp__mempalace__mempalace_search', kind: 'read', gate: 'allow' })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  const lines = readFileSync(auditFilePath(logger.logDir, now), 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  assert.equal(JSON.parse(lines[1]).kind, 'read')
})

test('写入失败显式报错但不抛出', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-fail-'))
  const blocker = path.join(temp, 'not-a-dir')
  writeFileSync(blocker, 'x')
  const errors = []
  const logger = new AuditLogger({
    dir: blocker,
    logger: { error: (message) => errors.push(message) },
  })
  const result = logger.append({ ts: new Date().toISOString() })
  assert.equal(result.ok, false)
  assert.ok(errors.some((message) => message.includes('审计日志写入失败')))
  assert.ok(logger.lastError instanceof Error)
})

test('结果分类覆盖成功、拒绝、取消与错误', () => {
  assert.equal(classifyOutcome({ isError: false }), 'ok')
  assert.equal(classifyOutcome({ isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } }), 'denied')
  assert.equal(classifyOutcome({ isError: true, error: { info: { code: 'APPROVAL_UNAVAILABLE' } } }), 'denied')
  assert.equal(classifyOutcome({ isError: true, error: { info: { code: 'ABORTED' } } }), 'cancelled')
  assert.equal(classifyOutcome({ isError: true, error: { info: { code: 'ABORTED_BEFORE_DISPATCH' } } }), 'cancelled')
  assert.equal(classifyOutcome({ isError: true, error: { info: { code: 'MCP_TIMEOUT' } } }), 'error')
})

test('resolveDshHome 尊重 DSH_HOME 环境变量', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '/tmp/custom-dsh' }), '/tmp/custom-dsh')
})
