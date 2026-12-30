/**
 * 外部适配器本地审计导入：从 OpenCode 本地会话库与思源智能体会话文件
 * 只读提取 MemPalace 工具调用元数据，追加到 Hunyi 本地审计 JSONL。
 *
 * 只保留：时间、agent、session、工具名、读写类别、门禁映射、结果、耗时、目标 key。
 * 绝不写入工具参数、命令、对话正文或结果文本。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { auditFilePath } from './audit.js'
import { resolveDshHome } from './paths.js'
import { siyuanPaths } from './siyuan.js'

export class AuditImportError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'AuditImportError'
  }
}

const KNOWN_READ_ONLY = new Set([
  'mempalace_status',
  'mempalace_list_wings',
  'mempalace_list_rooms',
  'mempalace_list_drawers',
  'mempalace_list_artifacts',
  'mempalace_get_drawer',
  'mempalace_get_taxonomy',
  'mempalace_search',
  'mempalace_check_duplicate',
  'mempalace_kg_query',
  'mempalace_kg_stats',
  'mempalace_kg_timeline',
  'mempalace_kg_list',
  'mempalace_diary_read',
  'mempalace_artifact_get',
  'mempalace_load_tools',
  'load_tools',
])

function homeDir(env = process.env) {
  const value = env.HOME && String(env.HOME).trim()
  if (value) return path.resolve(value)
  return os.homedir()
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * 归一化 MemPalace 工具名：
 * - `mcp__mempalace__mempalace_search` → `mempalace_search`
 * - `mcp______mempalace_kg_add` → `mempalace_kg_add`
 * - `mempalace_mempalace_get_drawer` → `mempalace_get_drawer`
 */
export function normalizeMempalaceToolName(raw) {
  let name = String(raw ?? '').trim()
  if (!name) return ''
  if (name.startsWith('mcp__')) {
    const parts = name.split('__').filter(Boolean)
    if (parts.length > 0) name = parts[parts.length - 1]
  }
  name = name.replace(/^mcp_+/, '')
  while (name.startsWith('mempalace_mempalace_')) {
    name = name.slice('mempalace_'.length)
  }
  return name
}

export function isMempalaceToolName(raw) {
  const name = normalizeMempalaceToolName(raw)
  return /mempalace/i.test(name)
}

export function classifyMempalaceToolKind(nameOrRaw, readOnlyTools) {
  const name = normalizeMempalaceToolName(nameOrRaw)
  if (readOnlyTools instanceof Set && (readOnlyTools.has(name) || readOnlyTools.has(nameOrRaw))) return 'read'
  if (Array.isArray(readOnlyTools)) {
    const set = new Set(readOnlyTools.map((item) => normalizeMempalaceToolName(item)))
    if (set.has(name)) return 'read'
  }
  if (KNOWN_READ_ONLY.has(name)) return 'read'
  const suffix = name.replace(/^mempalace_/, '')
  if (/(?:^|_)(get|list|search|read|status|query|stats|timeline|check|taxonomy|load)(?:_|$)/.test(suffix)) return 'read'
  return 'write'
}

function extractTargetFromInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  if (typeof input.drawer_id === 'string' && input.drawer_id) return `drawer:${input.drawer_id}`
  if (typeof input.wing === 'string' && input.wing) return `wing:${input.wing}`
  return undefined
}

function baseExternalEntry({ agent, session, tsMs, rawTool, kind, result, target, durationMs, entryId }) {
  const entry = {
    ts: new Date(tsMs).toISOString(),
    agent,
    session: session || null,
    tool: normalizeMempalaceToolName(rawTool),
    kind,
    gate: kind === 'read' ? 'allow' : 'ask',
    policy: kind === 'read' ? 'readonly' : 'write',
    result,
    imported: true,
    entryId,
  }
  if (target) entry.target = target
  if (Number.isFinite(durationMs) && durationMs >= 0) entry.durationMs = Math.round(durationMs)
  return entry
}

export function parseOpenCodeToolPart(row, options = {}) {
  if (!row || typeof row.data !== 'string') return null
  const data = safeJson(row.data)
  if (!data || data.type !== 'tool') return null
  const rawName = data.name || data.tool
  if (!isMempalaceToolName(rawName)) return null
  const state = data.state && typeof data.state === 'object' ? data.state : {}
  const status = String(state.status || '').toLowerCase()
  if (status && /^(running|pending|queued|starting)/.test(status)) return null
  let result = 'ok'
  if (state.error || /^(error|failed)/.test(status)) result = 'error'
  else if (/cancel|abort/.test(status)) result = 'cancelled'
  else if (/deny|reject/.test(status)) result = 'denied'

  const created = Number(data.time?.created ?? row.time_created)
  if (!Number.isFinite(created) || created <= 0) return null
  const completed = Number(data.time?.completed)
  const durationMs = Number.isFinite(completed) && completed >= created ? completed - created : undefined
  const callId = data.id || row.call_id || `${row.message_id || ''}:${row.ordinal ?? ''}`
  const kind = classifyMempalaceToolKind(rawName, options.readOnlyTools)
  const target = extractTargetFromInput(state.input)
  const entryId = `opencode:${row.session_id}:${callId}`
  return baseExternalEntry({
    agent: 'opencode',
    session: row.session_id,
    tsMs: created,
    rawTool: rawName,
    kind,
    result,
    target,
    durationMs,
    entryId,
  })
}

export function resolveOpenCodeDb(env = process.env, explicit) {
  if (explicit) return path.resolve(explicit)
  if (env.HUNYI_OPENCODE_DB && String(env.HUNYI_OPENCODE_DB).trim()) return path.resolve(env.HUNYI_OPENCODE_DB)
  const home = homeDir(env)
  const candidates = []
  if (env.XDG_DATA_HOME && String(env.XDG_DATA_HOME).trim()) {
    candidates.push(path.join(path.resolve(env.XDG_DATA_HOME), 'opencode', 'opencode.db'))
  }
  candidates.push(path.join(home, '.local', 'share', 'opencode', 'opencode.db'))
  candidates.push(path.join(home, 'Library', 'Application Support', 'rune-opencode.stable', 'opencode.sqlite'))
  return candidates.find((file) => existsSync(file)) || candidates[0]
}

function queryOpenCodeRowsViaCli(dbPath, sinceMs, untilMs) {
  const sql = `SELECT session_id, time_created, data FROM session_part WHERE type = 'tool' AND time_created >= ${Math.trunc(sinceMs)} AND time_created <= ${Math.trunc(untilMs)}`
  const result = spawnSync('sqlite3', ['-readonly', '-json', dbPath, sql], {
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new Error(result.error?.message || result.stderr || `sqlite3 退出码 ${result.status}`)
  }
  const parsed = safeJson(result.stdout || '[]')
  return Array.isArray(parsed) ? parsed : []
}

async function queryOpenCodeRows(dbPath, sinceMs, untilMs) {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const stmt = db.prepare(
        "SELECT session_id, time_created, data FROM session_part WHERE type = 'tool' AND time_created >= ? AND time_created <= ?",
      )
      return stmt.all(Math.trunc(sinceMs), Math.trunc(untilMs)).map((row) => ({ ...row }))
    } finally {
      db.close()
    }
  } catch {
    return queryOpenCodeRowsViaCli(dbPath, sinceMs, untilMs)
  }
}

export async function collectOpenCodeAuditEntries(options = {}) {
  const env = options.env || process.env
  const now = options.now || new Date()
  const days = options.days ?? 30
  const dbPath = resolveOpenCodeDb(env, options.dbPath)
  const sinceMs = now.getTime() - days * 86400000
  const untilMs = now.getTime()
  if (!existsSync(dbPath)) {
    return { entries: [], dbPath, exists: false, warnings: [] }
  }
  let rows
  try {
    rows = await queryOpenCodeRows(dbPath, sinceMs, untilMs)
  } catch (error) {
    return { entries: [], dbPath, exists: true, warnings: [`OpenCode 会话库读取失败：${error?.message || String(error)}`] }
  }
  const entries = []
  const seen = new Set()
  for (const row of rows) {
    const entry = parseOpenCodeToolPart(row, options)
    if (!entry || seen.has(entry.entryId)) continue
    const ts = Date.parse(entry.ts)
    if (!Number.isFinite(ts) || ts < sinceMs || ts > untilMs) continue
    seen.add(entry.entryId)
    entries.push(entry)
  }
  entries.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  return { entries, dbPath, exists: true, warnings: [] }
}

export function resolveSiyuanSessionsDir(env = process.env, explicit) {
  if (explicit) return path.resolve(explicit)
  if (env.HUNYI_SIYUAN_SESSIONS_DIR && String(env.HUNYI_SIYUAN_SESSIONS_DIR).trim()) {
    return path.resolve(env.HUNYI_SIYUAN_SESSIONS_DIR)
  }
  const paths = siyuanPaths(env)
  return paths.workspace ? path.join(paths.workspace, 'data', 'storage', 'ai', 'agent', 'sessions') : null
}

function classifySiyuanResult(toolCall) {
  const state = String(toolCall?.state || '').toLowerCase()
  if (/cancel|abort/.test(state)) return 'cancelled'
  if (/deny|reject/.test(state)) return 'denied'
  if (/fail|error/.test(state)) return 'error'
  const text = String(toolCall?.result || '')
  if (/"success"\s*:\s*false/.test(text) || /^\[tool_error\]/i.test(text)) return 'error'
  return 'ok'
}

export function collectSiyuanAuditEntries(options = {}) {
  const env = options.env || process.env
  const now = options.now || new Date()
  const days = options.days ?? 30
  const sessionsDir = resolveSiyuanSessionsDir(env, options.sessionsDir)
  const sinceMs = now.getTime() - days * 86400000
  const untilMs = now.getTime()
  if (!sessionsDir || !existsSync(sessionsDir)) {
    return { entries: [], sessionsDir: sessionsDir || null, exists: false, warnings: [] }
  }
  let dirs = []
  try {
    dirs = readdirSync(sessionsDir, { withFileTypes: true })
      .filter((item) => item.isDirectory())
      .map((item) => item.name)
      .sort()
  } catch (error) {
    return { entries: [], sessionsDir, exists: true, warnings: [`思源会话目录读取失败：${error?.message || String(error)}`] }
  }
  const entries = []
  const seen = new Set()
  const warnings = []
  for (const dir of dirs) {
    const file = path.join(sessionsDir, dir, 'session.json')
    if (!existsSync(file)) continue
    let session
    try {
      session = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    const sessionId = session?.id || dir
    for (const item of Array.isArray(session?.entries) ? session.entries : []) {
      const tsRaw = Number(item?.timestamp)
      if (!Number.isFinite(tsRaw) || tsRaw < sinceMs || tsRaw > untilMs) continue
      for (const toolCall of Array.isArray(item?.toolCalls) ? item.toolCalls : []) {
        const rawName = toolCall?.name
        if (!isMempalaceToolName(rawName)) continue
        const callId = toolCall?.id || item?.id || `${dir}:${entries.length}`
        const entryId = `siyuan:${sessionId}:${callId}`
        if (seen.has(entryId)) continue
        const kind = classifyMempalaceToolKind(rawName, options.readOnlyTools)
        const parsedArgs = typeof toolCall?.arguments === 'object' && toolCall.arguments
          ? toolCall.arguments
          : safeJson(toolCall?.argumentsJSON || '')
        const entry = baseExternalEntry({
          agent: 'siyuan',
          session: sessionId,
          tsMs: tsRaw,
          rawTool: rawName,
          kind,
          result: classifySiyuanResult(toolCall),
          target: extractTargetFromInput(parsedArgs),
          durationMs: undefined,
          entryId,
        })
        seen.add(entryId)
        entries.push(entry)
      }
    }
  }
  entries.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  return { entries, sessionsDir, exists: true, warnings }
}

export async function collectExternalAuditEntries(options = {}) {
  const source = options.source || 'all'
  let opencode = { entries: [], warnings: [] }
  let siyuan = { entries: [], warnings: [] }
  if (source === 'all' || source === 'opencode') {
    opencode = await collectOpenCodeAuditEntries(options)
  }
  if (source === 'all' || source === 'siyuan') {
    siyuan = collectSiyuanAuditEntries(options)
  }
  return {
    opencode,
    siyuan,
    warnings: [...(opencode.warnings || []), ...(siyuan.warnings || [])],
  }
}

export function readImportedEntryIds(dshHome) {
  const logDir = path.join(dshHome, 'hunyi', 'logs')
  const ids = new Set()
  if (!existsSync(logDir)) return ids
  let files = []
  try {
    files = readdirSync(logDir).filter((file) => /^\d{4}-\d{2}\.jsonl$/.test(file))
  } catch {
    return ids
  }
  for (const file of files) {
    try {
      const content = readFileSync(path.join(logDir, file), 'utf8')
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue
        const entry = safeJson(line)
        if (entry?.entryId) ids.add(entry.entryId)
      }
    } catch {
      // 忽略单个文件读取失败
    }
  }
  return ids
}

/**
 * 导入外部会话元数据到本地审计 JSONL；按 entryId 幂等去重。
 */
export async function importExternalAudit(options = {}) {
  const env = options.env || process.env
  const dshHome = options.dshHome || resolveDshHome(env)
  const now = options.now || new Date()
  const days = options.days ?? 30
  const source = options.source || 'all'
  if (!['all', 'opencode', 'siyuan'].includes(source)) {
    throw new AuditImportError(`未知审计来源：${source}（可选 all / opencode / siyuan）`)
  }
  const collected = await collectExternalAuditEntries({ ...options, env, now, days, source })
  const existing = options.dedupe === false ? new Set() : readImportedEntryIds(dshHome)
  const fresh = []
  const counts = { opencode: 0, siyuan: 0 }
  let skipped = 0
  for (const item of [...collected.opencode.entries, ...collected.siyuan.entries]) {
    if (existing.has(item.entryId)) {
      skipped += 1
      continue
    }
    existing.add(item.entryId)
    counts[item.agent] += 1
    fresh.push(item)
  }
  fresh.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  let file = null
  if (fresh.length > 0 && options.write !== false) {
    file = auditFilePath(path.join(dshHome, 'hunyi', 'logs'), now)
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `${fresh.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8')
  }
  return {
    imported: counts,
    total: fresh.length,
    skipped,
    file,
    warnings: collected.warnings,
    sources: {
      opencode: { dbPath: collected.opencode.dbPath, exists: collected.opencode.exists, count: collected.opencode.entries.length },
      siyuan: { sessionsDir: collected.siyuan.sessionsDir, exists: collected.siyuan.exists, count: collected.siyuan.entries.length },
    },
    entries: fresh,
  }
}

export async function runAuditImport(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  const now = options.now || new Date()
  const days = options.days ?? 30
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new AuditImportError('--days 必须是 1–365 的整数')
  }
  const result = await importExternalAudit({
    env,
    dshHome,
    now,
    days,
    source: options.source || 'all',
    ...(options.dbPath ? { dbPath: options.dbPath } : {}),
    ...(options.sessionsDir ? { sessionsDir: options.sessionsDir } : {}),
  })
  stdout.write(`外部会话审计导入（最近 ${days} 天，仅元数据，幂等去重）\n`)
  stdout.write(`OpenCode：${result.sources.opencode.exists ? `新增 ${result.imported.opencode} 条（共扫描 ${result.sources.opencode.count} 条 MemPalace 调用）` : `未找到会话库（${result.sources.opencode.dbPath || '未配置'}），跳过`}\n`)
  stdout.write(`思源：${result.sources.siyuan.exists ? `新增 ${result.imported.siyuan} 条（共扫描 ${result.sources.siyuan.count} 条 MemPalace 调用）` : `未找到会话目录（${result.sources.siyuan.sessionsDir || '未配置'}），跳过`}\n`)
  if (result.skipped > 0) stdout.write(`已存在，跳过 ${result.skipped} 条。\n`)
  if (result.warnings.length > 0) {
    for (const warning of result.warnings) stdout.write(`警告：${warning}\n`)
  }
  if (result.file) stdout.write(`已追加到本地审计：${result.file}\n`)
  stdout.write('说明：只导入时间、工具名、读写类别、门禁映射、结果、耗时与目标 key，不导入参数或对话正文。\n')
  return { ok: true, code: 0, ...result }
}
