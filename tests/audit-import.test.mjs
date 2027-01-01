import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {
  auditImportLockPath,
  classifyMempalaceToolKind,
  collectOpenCodeAuditEntries,
  collectSiyuanAuditEntries,
  importExternalAudit,
  normalizeMempalaceToolName,
  parseOpenCodeToolPart,
  runAuditImport,
  withAuditImportLock,
} from '../dsh-hunyi/src/audit-import.js'
import { sink } from './helpers/mock-hub.mjs'

const AUDIT_IMPORT_MODULE_URL = pathToFileURL(
  path.resolve(new URL('../dsh-hunyi/src/audit-import.js', import.meta.url).pathname),
).href

function makeFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-import-'))
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const dbPath = path.join(home, 'opencode.db')
  const workspace = path.join(root, 'siyuan')
  const sessionsDir = path.join(workspace, 'data', 'storage', 'ai', 'agent', 'sessions')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(sessionsDir, { recursive: true })

  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE session_part (
    message_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    type TEXT NOT NULL,
    call_id TEXT,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    data TEXT NOT NULL
  )`)
  const insert = db.prepare('INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const nowMs = new Date('2026-12-31T12:00:00.000Z').getTime()
  const toolPart = (name, status, input, id, createdOffset = -3600000) => JSON.stringify({
    type: 'tool',
    id,
    name,
    state: { status, input },
    time: { created: nowMs + createdOffset, completed: nowMs + createdOffset + 25 },
  })
  insert.run('m1', 'oc-session-1', 1, 'tool', 'call-1', nowMs - 3600000, nowMs - 3500000,
    toolPart('mempalace_mempalace_search', 'completed', { query: 'secret query', wing: 'wing_hunyi' }, 'call-1'))
  insert.run('m1', 'oc-session-1', 2, 'tool', 'call-2', nowMs - 3000000, nowMs - 2900000,
    toolPart('mempalace_mempalace_update_drawer', 'completed', { drawer_id: 'drawer-abc', content: 'secret content' }, 'call-2'))
  insert.run('m1', 'oc-session-1', 3, 'tool', 'call-3', nowMs - 2000000, nowMs - 1900000,
    toolPart('shell', 'completed', { command: 'echo secret' }, 'call-3'))
  insert.run('m1', 'oc-session-1', 4, 'tool', 'call-4', nowMs - 1000000, nowMs - 900000,
    toolPart('mempalace_mempalace_get_drawer', 'running', { drawer_id: 'drawer-running' }, 'call-4'))

  const sessionDir = path.join(sessionsDir, '20261231110000-sess1')
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify({
    id: 'siyuan-session-1',
    updatedAt: nowMs - 1000000,
    entries: [
      {
        id: 'entry-1',
        timestamp: nowMs - 3500000,
        toolCalls: [
          {
            id: 'sy-call-1',
            name: 'mcp______mempalace_kg_add',
            arguments: { content: 'secret siyuan content', subject: 'secret subject' },
            argumentsJSON: JSON.stringify({ content: 'secret siyuan content' }),
            state: 'finished',
            result: '[tool_output]\n{"success": true}',
          },
          {
            id: 'sy-call-2',
            name: 'block',
            arguments: { action: 'get' },
            state: 'finished',
            result: '[]',
          },
        ],
      },
      {
        id: 'entry-2',
        timestamp: nowMs - 2500000,
        toolCalls: [
          {
            id: 'sy-call-3',
            name: 'mcp______mempalace_get_drawer',
            argumentsJSON: JSON.stringify({ drawer_id: 'drawer-xyz' }),
            state: 'finished',
            result: '[tool_output]\n{"content": "secret"}',
          },
        ],
      },
      {
        id: 'entry-old',
        timestamp: nowMs - 40 * 86400000,
        toolCalls: [
          { id: 'sy-old', name: 'mcp______mempalace_search', state: 'finished', result: '{}' },
        ],
      },
    ],
  }))
  db.close()

  const env = {
    HOME: home,
    DSH_HOME: dshHome,
    HUNYI_OPENCODE_DB: dbPath,
    SIYUAN_WORKSPACE: workspace,
    PATH: '/usr/bin:/bin',
  }
  return { root, home, dshHome, dbPath, workspace, sessionsDir, env }
}

test('normalizeMempalaceToolName 与只读分类覆盖常见前缀', () => {
  assert.equal(normalizeMempalaceToolName('mcp__mempalace__mempalace_search'), 'mempalace_search')
  assert.equal(normalizeMempalaceToolName('mcp______mempalace_kg_add'), 'mempalace_kg_add')
  assert.equal(normalizeMempalaceToolName('mempalace_mempalace_get_drawer'), 'mempalace_get_drawer')
  assert.equal(classifyMempalaceToolKind('mcp__mempalace__mempalace_search'), 'read')
  assert.equal(classifyMempalaceToolKind('mempalace_mempalace_get_drawer'), 'read')
  assert.equal(classifyMempalaceToolKind('mcp______mempalace_kg_add'), 'write')
  assert.equal(classifyMempalaceToolKind('mempalace_delete_drawer'), 'write')
  assert.equal(classifyMempalaceToolKind('mempalace_custom_read_only', ['mempalace_custom_read_only']), 'read')
})

test('从 OpenCode SQLite 与思源会话只提取 MemPalace 元数据且不含正文', async () => {
  const fx = makeFixture()
  const now = new Date('2026-12-31T12:00:00.000Z')
  const opencode = await collectOpenCodeAuditEntries({ env: fx.env, now, days: 30 })
  assert.equal(opencode.exists, true)
  assert.equal(opencode.entries.length, 2)
  const search = opencode.entries.find((entry) => entry.tool === 'mempalace_search')
  assert.equal(search.agent, 'opencode')
  assert.equal(search.kind, 'read')
  assert.equal(search.gate, 'allow')
  assert.equal(search.target, 'wing:wing_hunyi')
  assert.equal(search.durationMs, 25)
  const update = opencode.entries.find((entry) => entry.tool === 'mempalace_update_drawer')
  assert.equal(update.kind, 'write')
  assert.equal(update.gate, 'ask')
  assert.equal(update.target, 'drawer:drawer-abc')

  const siyuan = collectSiyuanAuditEntries({ env: fx.env, now, days: 30 })
  assert.equal(siyuan.exists, true)
  assert.equal(siyuan.entries.length, 2)
  const add = siyuan.entries.find((entry) => entry.tool === 'mempalace_kg_add')
  assert.equal(add.agent, 'siyuan')
  assert.equal(add.kind, 'write')
  assert.equal(add.gate, 'ask')
  const get = siyuan.entries.find((entry) => entry.tool === 'mempalace_get_drawer')
  assert.equal(get.kind, 'read')
  assert.equal(get.target, 'drawer:drawer-xyz')

  const serialized = JSON.stringify([...opencode.entries, ...siyuan.entries])
  assert.ok(!serialized.includes('secret'))
  assert.ok(!serialized.includes('echo'))
  assert.ok(!serialized.includes('subject'))
})

test('importExternalAudit 幂等写入本地 JSONL，重复导入会跳过', async () => {
  const fx = makeFixture()
  const now = new Date('2026-12-31T12:00:00.000Z')
  const first = await importExternalAudit({ env: fx.env, now, days: 30 })
  assert.equal(first.total, 4)
  assert.deepEqual(first.imported, { opencode: 2, siyuan: 2 })
  assert.equal(first.skipped, 0)
  assert.ok(first.file && existsSync(first.file))
  assert.equal(statSync(first.file).mode & 0o777, 0o600)
  assert.equal(statSync(path.dirname(first.file)).mode & 0o777, 0o700)
  const lines = readFileSync(first.file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(lines.length, 4)
  assert.ok(lines.every((entry) => entry.imported === true && entry.entryId))
  assert.ok(lines.every((entry) => !('content' in entry) && !('arguments' in entry) && !('query' in entry)))
  const text = readFileSync(first.file, 'utf8')
  assert.ok(!text.includes('secret'))

  const second = await importExternalAudit({ env: fx.env, now, days: 30 })
  assert.equal(second.total, 0)
  assert.equal(second.skipped, 4)
  const linesAfter = readFileSync(first.file, 'utf8').trim().split('\n')
  assert.equal(linesAfter.length, 4)

  const out = sink()
  const cli = await runAuditImport({ env: fx.env, now, days: 30, stdout: out })
  assert.equal(cli.code, 0)
  assert.match(out.text, /OpenCode/)
  assert.match(out.text, /思源/)
  assert.match(out.text, /已存在，跳过 4 条/)
})

test('parseOpenCodeToolPart 净化 target 且 rowid 兜底 entryId 不碰撞', () => {
  const nowMs = new Date('2026-12-31T12:00:00.000Z').getTime()
  const makeRow = (rowid, input) => ({
    rowid,
    session_id: 's1',
    time_created: nowMs - 1000,
    data: JSON.stringify({
      type: 'tool',
      name: 'mempalace_update_drawer',
      state: { status: 'completed', input },
      time: { created: nowMs - 1000, completed: nowMs - 900 },
    }),
  })
  const dirty = parseOpenCodeToolPart(makeRow(1, { drawer_id: 'bad id with spaces secret', content: 'secret body' }))
  assert.ok(dirty)
  assert.equal(dirty.target, undefined)
  assert.ok(!JSON.stringify(dirty).includes('secret'))
  const a = parseOpenCodeToolPart(makeRow(2, { wing: 'wing_hunyi' }))
  const b = parseOpenCodeToolPart(makeRow(3, { wing: 'wing_hunyi' }))
  assert.equal(a.target, 'wing:wing_hunyi')
  assert.notEqual(a.entryId, b.entryId)
  assert.match(a.entryId, /s1:2/)
  const tooLong = parseOpenCodeToolPart(makeRow(4, { wing: 'w'.repeat(200) }))
  assert.equal(tooLong.target, undefined)
})

test('importExternalAudit 跨月条目写入各自月份 JSONL', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-month-'))
  const dshHome = path.join(root, 'dsh')
  const workspace = path.join(root, 'siyuan')
  const sessionsDir = path.join(workspace, 'data', 'storage', 'ai', 'agent', 'sessions', 'sess-multi')
  mkdirSync(sessionsDir, { recursive: true })
  const now = new Date('2026-12-31T12:00:00.000Z')
  const nov = new Date('2026-11-20T12:00:00.000Z').getTime()
  const dec = new Date('2026-12-30T12:00:00.000Z').getTime()
  writeFileSync(path.join(sessionsDir, 'session.json'), JSON.stringify({
    id: 'sess-multi',
    entries: [
      { id: 'e1', timestamp: nov, toolCalls: [{ id: 'c1', name: 'mcp______mempalace_search', state: 'finished', result: '{}' }] },
      { id: 'e2', timestamp: dec, toolCalls: [{ id: 'c2', name: 'mcp______mempalace_get_drawer', state: 'finished', result: '{}' }] },
    ],
  }))
  const env = { HOME: path.join(root, 'home'), DSH_HOME: dshHome, SIYUAN_WORKSPACE: workspace, HUNYI_OPENCODE_DB: path.join(root, 'missing.db'), PATH: '/usr/bin:/bin' }
  const result = await importExternalAudit({ env, now, days: 60 })
  assert.equal(result.total, 2)
  assert.equal(result.files.length, 2)
  assert.ok(result.files.some((file) => file.endsWith('2026-11.jsonl')))
  assert.ok(result.files.some((file) => file.endsWith('2026-12.jsonl')))
  assert.ok(!readFileSync(result.files.find((file) => file.endsWith('2026-11.jsonl')), 'utf8').includes('2026-12'))
  const second = await importExternalAudit({ env, now, days: 60 })
  assert.equal(second.total, 0)
  assert.equal(second.skipped, 2)
})

test('异常 OpenCode 行（非法时间戳/非文本 session）被安全跳过并归一化 session', () => {
  const nowMs = new Date('2026-12-31T12:00:00.000Z').getTime()
  const okRow = {
    rowid: 2,
    session_id: 12345,
    time_created: nowMs,
    data: JSON.stringify({
      type: 'tool',
      name: 'mempalace_search',
      state: { status: 'completed', input: { query: 'secret' } },
      time: { created: nowMs - 1000, completed: nowMs - 900 },
    }),
  }
  const entry = parseOpenCodeToolPart(okRow)
  assert.equal(entry.session, '12345')
  assert.equal(entry.tool, 'mempalace_search')
  const hugeRow = {
    ...okRow,
    data: JSON.stringify({
      type: 'tool', name: 'mempalace_search', state: { status: 'completed' }, time: { created: 1e20 },
    }),
  }
  assert.equal(parseOpenCodeToolPart(hugeRow), null)
  const weirdSession = parseOpenCodeToolPart({ ...okRow, session_id: { nested: true } })
  assert.equal(weirdSession.session, null)
  assert.ok(!weirdSession.entryId.includes('[object Object]'))
})

test('未知工具不按名称子串猜只读（fail-closed 记为写入）', () => {
  assert.equal(classifyMempalaceToolKind('mempalace_get_or_create_drawer'), 'write')
  assert.equal(classifyMempalaceToolKind('mempalace_search_replace'), 'write')
  assert.equal(classifyMempalaceToolKind('mempalace_search_replace', ['mempalace_search_replace']), 'read')
})

test('runAuditImport --dry-run 只预览不写本地审计', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-dry-'))
  const dshHome = path.join(root, 'dsh')
  const workspace = path.join(root, 'siyuan')
  const sessionsDir = path.join(workspace, 'data', 'storage', 'ai', 'agent', 'sessions', 'sess-dry')
  mkdirSync(sessionsDir, { recursive: true })
  const now = new Date('2026-12-31T12:00:00.000Z')
  writeFileSync(path.join(sessionsDir, 'session.json'), JSON.stringify({
    id: 'sess-dry',
    entries: [{ id: 'e1', timestamp: now.getTime() - 1000, toolCalls: [{ id: 'c1', name: 'mcp______mempalace_search', state: 'finished', result: '{}' }] }],
  }))
  const env = { HOME: path.join(root, 'home'), DSH_HOME: dshHome, SIYUAN_WORKSPACE: workspace, HUNYI_OPENCODE_DB: path.join(root, 'missing.db'), PATH: '/usr/bin:/bin' }
  const out = sink()
  const result = await runAuditImport({ env, now, days: 30, dryRun: true, stdout: out })
  assert.equal(result.code, 0)
  assert.equal(result.total, 1)
  assert.match(out.text, /dry-run/)
  assert.equal(existsSync(path.join(dshHome, 'hunyi', 'logs')), false)
})

test('外部来源不可用时优雅跳过并给出来源路径', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-empty-'))
  const env = { HOME: root, DSH_HOME: path.join(root, 'dsh'), PATH: '/usr/bin:/bin' }
  const now = new Date('2026-12-31T12:00:00.000Z')
  const result = await importExternalAudit({ env, now, days: 7 })
  assert.equal(result.total, 0)
  assert.equal(result.sources.opencode.exists, false)
  assert.ok(result.sources.opencode.dbPath)
  assert.equal(result.sources.siyuan.exists, false)
  assert.equal(result.warnings.length, 0)
})

test('importExternalAudit 跨进程并发导入同一批 entryId 时每条只写入一次', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-concurrent-'))
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const workspace = path.join(root, 'siyuan')
  const sessionsDir = path.join(workspace, 'data', 'storage', 'ai', 'agent', 'sessions', 'sess-concurrent')
  mkdirSync(sessionsDir, { recursive: true })
  const now = new Date('2026-12-31T12:00:00.000Z')
  const toolCalls = []
  for (let index = 0; index < 30; index += 1) {
    toolCalls.push({
      id: `call-${index}`,
      name: 'mcp______mempalace_search',
      state: 'finished',
      result: '{}',
    })
  }
  writeFileSync(path.join(sessionsDir, 'session.json'), JSON.stringify({
    id: 'sess-concurrent',
    entries: [{ id: 'entry-1', timestamp: now.getTime() - 1000, toolCalls }],
  }))
  const env = {
    HOME: home,
    DSH_HOME: dshHome,
    SIYUAN_WORKSPACE: workspace,
    HUNYI_OPENCODE_DB: path.join(root, 'missing.db'),
    PATH: '/usr/bin:/bin',
  }
  const script = `import { runAuditImport } from ${JSON.stringify(AUDIT_IMPORT_MODULE_URL)}
const out = { write() { return true } }
const result = await runAuditImport({
  env: process.env,
  now: new Date('2026-12-31T12:00:00.000Z'),
  days: 30,
  source: 'siyuan',
  stdout: out,
})
process.stdout.write(JSON.stringify({ total: result.total, skipped: result.skipped }))
`
  const runChild = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`子进程导入失败（退出码 ${code}）：${stderr}`))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch (error) {
        reject(new Error(`子进程输出无法解析：${stdout}（${error.message}）`))
      }
    })
  })

  const results = await Promise.all([runChild(), runChild(), runChild()])
  assert.equal(results.reduce((sum, item) => sum + item.total, 0), 30)
  const file = path.join(dshHome, 'hunyi', 'logs', '2026-12.jsonl')
  assert.ok(existsSync(file))
  const entries = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(entries.length, 30)
  assert.equal(new Set(entries.map((entry) => entry.entryId)).size, 30)
  assert.ok(entries.every((entry) => entry.imported === true))
  assert.equal(existsSync(auditImportLockPath(dshHome)), false)
})

test('withAuditImportLock 清理过期锁、超时报告并保留未过期锁', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-audit-lock-'))
  const dshHome = path.join(root, 'dsh')
  const lockPath = auditImportLockPath(dshHome)
  mkdirSync(path.dirname(lockPath), { recursive: true })
  writeFileSync(lockPath, 'stale-lock')
  const old = new Date(Date.now() - 120000)
  utimesSync(lockPath, old, old)
  let ran = false
  withAuditImportLock(dshHome, () => { ran = true }, {
    lockTimeoutMs: 500,
    lockStaleMs: 50,
    lockRetryMs: 5,
  })
  assert.equal(ran, true)
  assert.equal(existsSync(lockPath), false)

  writeFileSync(lockPath, 'busy-lock')
  assert.throws(
    () => withAuditImportLock(dshHome, () => { ran = false }, {
      lockTimeoutMs: 40,
      lockStaleMs: 60000,
      lockRetryMs: 5,
    }),
    /等待审计导入锁超时/,
  )
  assert.equal(readFileSync(lockPath, 'utf8'), 'busy-lock')
})
