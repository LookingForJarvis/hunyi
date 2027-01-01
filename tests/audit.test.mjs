import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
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
import { auditDirFromConfig, resolveAuditDirForCli, resolveDshHome } from '../dsh-hunyi/src/paths.js'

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
  const logger = new AuditLogger({ dshHome, env: {}, now: () => now, logger: { error() {} } })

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

test('AuditLogger 遵循 HUNYI_AUDIT_DIR 覆盖插件配置目录', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-env-'))
  const dshHome = path.join(temp, 'home')
  const configured = path.join(temp, 'configured')
  const envDir = path.join(temp, 'env-dir')
  const logger = new AuditLogger({
    dshHome,
    env: { HUNYI_AUDIT_DIR: envDir },
    dir: configured,
    now: () => new Date('2026-12-31T00:00:00Z'),
    logger: { error() {} },
  })
  const result = logger.append({
    ts: '2026-12-31T00:00:00.000Z',
    tool: 'mcp__mempalace__mempalace_status',
    kind: 'read',
    gate: 'allow',
    result: 'ok',
  })
  assert.equal(result.ok, true)
  assert.equal(result.file, path.join(envDir, '2026-12.jsonl'))
  assert.equal(existsSync(path.join(configured, '2026-12.jsonl')), false)
})

test('AuditLogger 只落盘元数据白名单字段，非法条目不会抛到宿主且敏感字段被过滤', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-sanitize-'))
  const dshHome = path.join(temp, 'home')
  const logger = new AuditLogger({ dshHome, env: {}, now: () => new Date('2026-12-31T00:00:00Z'), logger: { error() {} } })
  const result = logger.append({
    ts: '2026-12-31T00:00:00.000Z',
    tool: 'mcp__mempalace__mempalace_update_drawer',
    kind: 'write',
    gate: 'ask',
    result: 'ok',
    content: '很私人的正文',
    arguments: { secret: true },
    query: '秘密查询',
    metadata: { nested: 'x' },
  })
  assert.equal(result.ok, true)
  const line = readFileSync(result.file, 'utf8').trim()
  assert.ok(!line.includes('很私人的正文'))
  assert.ok(!line.includes('秘密查询'))
  assert.ok(!line.includes('secret'))
  assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ['gate', 'kind', 'result', 'tool', 'ts'])
  assert.equal(logger.append({ ts: 'bad', tool: 'x' }).ok, false)
  assert.equal(logger.append({ ts: '2026-12-31T00:00:00.000Z' }).ok, false)
})

test('AuditLogger 未显式传 env 时读取 process.env.HUNYI_AUDIT_DIR（真实插件路径）', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-process-env-'))
  const dshHome = path.join(temp, 'home')
  const envDir = path.join(temp, 'process-env-audit')
  const previous = process.env.HUNYI_AUDIT_DIR
  process.env.HUNYI_AUDIT_DIR = envDir
  try {
    const logger = new AuditLogger({
      dshHome,
      dir: path.join(temp, 'configured'),
      now: () => new Date('2026-12-31T00:00:00Z'),
      logger: { error() {} },
    })
    const result = logger.append({ ts: '2026-12-31T00:00:00.000Z', tool: 'mcp__mempalace__mempalace_status', kind: 'read' })
    assert.equal(result.ok, true)
    assert.equal(result.file, path.join(envDir, '2026-12.jsonl'))
  } finally {
    if (previous === undefined) delete process.env.HUNYI_AUDIT_DIR
    else process.env.HUNYI_AUDIT_DIR = previous
  }
})

test('resolveAuditDirForCli 读取 profile 插件行 audit.dir，且 HUNYI_AUDIT_DIR 优先', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-profile-'))
  const dshHome = path.join(temp, 'dsh')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  mkdirSync(profileDir, { recursive: true })
  const configuredDir = path.join(temp, 'custom-audit')
  writeFileSync(
    path.join(profileDir, 'cordis.patch.yml'),
    [
      '- id: hunyi-mempalace',
      "  name: '@deepseek-ai/dsh-mcp-client'",
      '- id: hunyi',
      '  name: dsh-hunyi',
      '  config:',
      '    audit:',
      '      enabled: true',
      `      dir: ${configuredDir}`,
      '',
    ].join('\n'),
  )
  const resolved = resolveAuditDirForCli({
    env: { HOME: temp, DSH_HOME: dshHome },
    dshHome,
    profile: 'desktop',
  })
  assert.equal(resolved, path.resolve(configuredDir))
  // CLI 默认 profile 为 hunyi 时回退读取 desktop profile 的 audit.dir
  const fallbackDesktop = resolveAuditDirForCli({
    env: { HOME: temp, DSH_HOME: dshHome, PATH: '/usr/bin:/bin' },
    dshHome,
    profile: 'hunyi',
  })
  assert.equal(fallbackDesktop, path.resolve(configuredDir))
  const overridden = resolveAuditDirForCli({
    env: { HOME: temp, DSH_HOME: dshHome, HUNYI_AUDIT_DIR: path.join(temp, 'env-audit') },
    dshHome,
    profile: 'desktop',
  })
  assert.equal(overridden, path.join(temp, 'env-audit'))
})

test('写入失败显式报错但不抛出，并写 audit-error marker 供 doctor 告警', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-fail-'))
  const dshHome = path.join(temp, 'home')
  const blocker = path.join(temp, 'not-a-dir')
  writeFileSync(blocker, 'x')
  const errors = []
  const logger = new AuditLogger({
    dshHome,
    env: {},
    dir: blocker,
    logger: { error: (message) => errors.push(message) },
  })
  const result = logger.append({ ts: new Date().toISOString(), tool: 'mcp__mempalace__mempalace_status', kind: 'read' })
  assert.equal(result.ok, false)
  assert.ok(errors.some((message) => message.includes('审计日志写入失败')))
  assert.ok(logger.lastError instanceof Error)
  const markerFile = path.join(dshHome, 'hunyi', 'state', 'audit-error.json')
  const marker = JSON.parse(readFileSync(markerFile, 'utf8'))
  assert.equal(marker.dir, blocker)
  assert.match(marker.message, /EEXIST|ENOTDIR|EACCES|file already exists|not a directory|Permission/i)

  const okLogger = new AuditLogger({ dshHome, env: {}, dir: path.join(temp, 'logs'), logger: { error() {} } })
  assert.equal(okLogger.append({ ts: new Date().toISOString(), tool: 'mcp__mempalace__mempalace_status', kind: 'read' }).ok, true)
  assert.equal(existsSync(markerFile), false)
})

test('审计日志目录与文件权限收紧为 0700/0600', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-mode-'))
  const dshHome = path.join(temp, 'home')
  const now = new Date('2026-12-31T00:00:00Z')
  const logger = new AuditLogger({ dshHome, env: {}, now: () => now, logger: { error() {} } })
  const result = logger.append({ ts: now.toISOString(), tool: 'mcp__mempalace__mempalace_status', kind: 'read' })
  assert.equal(result.ok, true)
  assert.equal(statSync(result.file).mode & 0o777, 0o600)
  assert.equal(statSync(path.dirname(result.file)).mode & 0o777, 0o700)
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
