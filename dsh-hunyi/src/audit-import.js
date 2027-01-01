/**
 * 外部适配器本地审计导入：从 OpenCode 本地会话库与思源智能体会话文件
 * 只读提取 MemPalace 工具调用元数据，追加到 Hunyi 本地审计 JSONL。
 *
 * 只保留：时间、agent、session、工具名、读写类别、门禁映射、结果、耗时、目标 key。
 * 绝不写入工具参数、命令、对话正文或结果文本。
 */
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { auditErrorMarkerPath, monthKey, sanitizeAuditEntry } from './audit.js'
import { ensurePrivateDir, writePrivateFile } from './fs-util.js'
import { hunyiStateDir, resolveAuditDirForCli, resolveDshHome } from './paths.js'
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
  // 未知工具默认按写入处理（fail-closed），不按名称子串猜只读，避免未来写工具被误记。
  return 'write'
}

function safeTargetSegment(value, maxLength = 80) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength) return undefined
  if (trimmed.includes('..') || trimmed.startsWith('/') || trimmed.startsWith('\\')) return undefined
  return /^[\p{L}\p{N}_.:/-]+$/u.test(trimmed) ? trimmed : undefined
}

function extractTargetFromInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  if (typeof input.drawer_id === 'string' && input.drawer_id) {
    const id = safeTargetSegment(input.drawer_id, 120)
    return id ? `drawer:${id}` : undefined
  }
  if (typeof input.wing === 'string' && input.wing) {
    const wing = safeTargetSegment(input.wing)
    return wing ? `wing:${wing}` : undefined
  }
  return undefined
}

function normalizeSessionId(value) {
  if (typeof value === 'string') return value.trim() || null
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function baseExternalEntry({ agent, session, tsMs, rawTool, kind, result, target, durationMs, entryId }) {
  const ts = Number(tsMs)
  if (!Number.isFinite(ts) || ts <= 0 || ts > 8.64e15) return null
  const tool = normalizeMempalaceToolName(rawTool)
  if (!tool) return null
  const entry = {
    ts: new Date(ts).toISOString(),
    agent,
    session: normalizeSessionId(session),
    tool,
    kind,
    gate: kind === 'read' ? 'allow' : 'ask',
    policy: kind === 'read' ? 'readonly' : 'write',
    result,
    imported: true,
    entryId: typeof entryId === 'string' ? entryId : String(entryId || ''),
  }
  if (!entry.entryId) return null
  if (target) entry.target = target
  if (Number.isFinite(durationMs) && durationMs >= 0) entry.durationMs = Math.round(durationMs)
  return sanitizeAuditEntry(entry)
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
  if (!Number.isFinite(created) || created <= 0 || created > 8.64e15) return null
  const completed = Number(data.time?.completed)
  const durationMs = Number.isFinite(completed) && completed >= created ? completed - created : undefined
  const callId = data.id || row.call_id || row.rowid || `${row.message_id ?? ''}:${row.ordinal ?? ''}:${created}`
  const kind = classifyMempalaceToolKind(rawName, options.readOnlyTools)
  const target = extractTargetFromInput(state.input)
  const entryId = `opencode:${normalizeSessionId(row.session_id) || 'unknown'}:${callId}`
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
  const sql = `SELECT rowid AS rowid, session_id, time_created, data FROM session_part WHERE type = 'tool' AND time_created >= ${Math.trunc(sinceMs)} AND time_created <= ${Math.trunc(untilMs)}`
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
        "SELECT rowid AS rowid, session_id, time_created, data FROM session_part WHERE type = 'tool' AND time_created >= ? AND time_created <= ?",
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
  const warnings = []
  for (const row of rows) {
    let entry
    try {
      entry = parseOpenCodeToolPart(row, options)
    } catch (error) {
      warnings.push(`跳过异常 OpenCode 会话行：${error?.message || String(error)}`)
      continue
    }
    if (!entry || seen.has(entry.entryId)) continue
    const ts = Date.parse(entry.ts)
    if (!Number.isFinite(ts) || ts < sinceMs || ts > untilMs) continue
    seen.add(entry.entryId)
    entries.push(entry)
  }
  entries.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  return { entries, dbPath, exists: true, warnings }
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
    const sessionId = normalizeSessionId(session?.id) || normalizeSessionId(dir) || 'unknown'
    const sessionEntries = Array.isArray(session?.entries) ? session.entries : []
    for (const [entryIndex, item] of sessionEntries.entries()) {
      const tsRaw = Number(item?.timestamp)
      if (!Number.isFinite(tsRaw) || tsRaw < sinceMs || tsRaw > untilMs) continue
      const toolCalls = Array.isArray(item?.toolCalls) ? item.toolCalls : []
      for (const [callIndex, toolCall] of toolCalls.entries()) {
        const rawName = toolCall?.name
        if (!isMempalaceToolName(rawName)) continue
        const callId = toolCall?.id || item?.id || `${dir}:${entryIndex}:${callIndex}`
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
        if (!entry) continue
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

export function readImportedEntryIds(dshHome, options = {}) {
  const logDir = resolveAuditDirForCli({
    env: options.env,
    dshHome,
    explicit: options.auditDir,
    configured: options.auditDirConfig,
    profile: options.profile,
  })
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

const LOCK_RETRY_MS = 20
const LOCK_TIMEOUT_MS = 10000
const LOCK_STALE_MS = 60000

function sleepSync(ms) {
  const buffer = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(buffer), 0, 0, Math.max(1, ms))
}

export function auditImportLockPath(dshHome) {
  return path.join(hunyiStateDir(dshHome), 'audit-import.lock')
}

/**
 * 跨进程互斥锁：使用排他创建锁文件（wx）串行化外部审计去重 + 追加。
 * 进程崩溃遗留的锁超过 staleMs 后会被视为失效并清理。
 */
export function withAuditImportLock(dshHome, fn, options = {}) {
  const lockPath = options.lockPath || auditImportLockPath(dshHome)
  const stateDir = path.dirname(lockPath)
  const timeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS
  const staleMs = options.lockStaleMs ?? LOCK_STALE_MS
  const retryMs = options.lockRetryMs ?? LOCK_RETRY_MS
  ensurePrivateDir(stateDir)
  const deadline = Date.now() + timeoutMs
  let fd = null
  let lockIdentity = null
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
      try {
        const stat = fstatSync(fd)
        lockIdentity = { dev: stat.dev, ino: stat.ino }
      } catch {
        lockIdentity = null
      }
      try {
        writeFileSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`)
      } catch {
        // 锁归属信息写入失败不影响互斥本身。
      }
      try {
        chmodSync(lockPath, 0o600)
      } catch {
        // ignore chmod failure
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw new AuditImportError(`无法创建审计导入锁（${lockPath}）：${error?.message || String(error)}`)
      }
      let stale = false
      let staleIdentity = null
      try {
        const stat = statSync(lockPath)
        stale = Date.now() - stat.mtimeMs > staleMs
        if (stale) staleIdentity = { dev: stat.dev, ino: stat.ino }
      } catch {
        // 锁刚被释放时继续重试。
      }
      if (stale) {
        try {
          // 只清理同一 inode 的过期锁，避免误删其他进程刚获取的新锁。
          const current = lstatSync(lockPath)
          if (current.dev === staleIdentity.dev && current.ino === staleIdentity.ino) {
            unlinkSync(lockPath)
          }
          continue
        } catch {
          // 其他进程同时清理或释放，继续重试。
        }
      }
      if (Date.now() >= deadline) {
        throw new AuditImportError(`等待审计导入锁超时（${lockPath}）；请稍后重试或检查是否有其他导入进程卡住`)
      }
      sleepSync(retryMs)
    }
  }
  try {
    return fn()
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore close failure
    }
    try {
      // 释放前核对 inode，确保不会误删已由其他进程重新创建的锁文件。
      const current = lstatSync(lockPath)
      if (!lockIdentity || (current.dev === lockIdentity.dev && current.ino === lockIdentity.ino)) {
        unlinkSync(lockPath)
      }
    } catch {
      // 锁已被清理时不报错
    }
  }
}

function appendAuditEntriesUnlocked(dshHome, entries, options = {}) {
  const env = options.env || process.env
  const now = options.now || new Date()
  const logDir = options.logDir || resolveAuditDirForCli({
    env,
    dshHome,
    explicit: options.auditDir,
    configured: options.auditDirConfig,
    profile: options.profile,
  })
  const files = []
  if (!Array.isArray(entries) || entries.length === 0) {
    return { files, file: null, logDir, skipped: 0 }
  }
  const validEntries = []
  let skipped = 0
  for (const entry of entries) {
    const sanitized = sanitizeAuditEntry(entry)
    if (sanitized) validEntries.push(sanitized)
    else skipped += 1
  }
  if (validEntries.length === 0) {
    return { files, file: null, logDir, skipped }
  }
  const byMonth = new Map()
  for (const entry of validEntries) {
    const key = monthKey(new Date(entry.ts))
    if (!byMonth.has(key)) byMonth.set(key, [])
    byMonth.get(key).push(entry)
  }
  try {
    for (const [month, monthEntries] of [...byMonth.entries()].sort()) {
      const target = path.join(logDir, `${month}.jsonl`)
      ensurePrivateDir(logDir)
      appendFileSync(target, `${monthEntries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      try {
        chmodSync(target, 0o600)
      } catch {
        // ignore permission tightening failure
      }
      files.push(target)
    }
    try {
      const marker = auditErrorMarkerPath(dshHome)
      if (existsSync(marker)) unlinkSync(marker)
    } catch {
      // marker 清理失败不影响导入结果
    }
  } catch (error) {
    try {
      writePrivateFile(
        auditErrorMarkerPath(dshHome),
        `${JSON.stringify({
          at: now.toISOString(),
          file: path.join(logDir, `${monthKey(now)}.jsonl`),
          dir: logDir,
          source: 'audit-import',
          message: error?.message || String(error),
        }, null, 2)}\n`,
      )
    } catch {
      // ignore marker failure
    }
    throw new AuditImportError(`审计导入写入失败（${logDir}）：${error?.message || String(error)}`)
  }
  return { files, file: files[0] || null, logDir, skipped }
}

function readEntryIdsForOptions(dshHome, options = {}) {
  return readImportedEntryIds(dshHome, {
    env: options.env,
    auditDir: options.auditDir,
    auditDirConfig: options.auditDirConfig,
    profile: options.profile,
  })
}

function filterByEntryIds(dshHome, entries, options = {}, preloaded = null) {
  const dedupe = options.dedupe !== false
  const seen = dedupe ? new Set(preloaded || readEntryIdsForOptions(dshHome, options)) : new Set()
  const fresh = []
  let skipped = 0
  for (const entry of entries) {
    const id = entry && typeof entry === 'object' ? entry.entryId : undefined
    if (typeof id === 'string' && id) {
      if (seen.has(id)) {
        skipped += 1
        continue
      }
      seen.add(id)
    }
    fresh.push(entry)
  }
  return { fresh, skipped, seen }
}

/**
 * 把已构造好的外部审计元数据条目按月份追加到本地审计目录（0600/0700）。
 * 写入前在跨进程锁内重读 entryId 去重并二次校验；失败时写 audit-error marker 并抛出 AuditImportError。
 */
export function appendAuditEntries(dshHome, entries, options = {}) {
  return withAuditImportLock(
    dshHome,
    () => {
      let selected = Array.isArray(entries) ? entries : []
      let duplicateSkipped = 0
      if (selected.length > 0 && options.dedupe !== false) {
        const first = filterByEntryIds(dshHome, selected, options)
        selected = first.fresh
        duplicateSkipped += first.skipped
        if (selected.length > 0) {
          // 二次校验：追加前再次读取磁盘 entryId，避免其他进程/旧版本已写入相同记录。
          const second = filterByEntryIds(dshHome, selected, options)
          selected = second.fresh
          duplicateSkipped += second.skipped
        }
      }
      const result = appendAuditEntriesUnlocked(dshHome, selected, options)
      return { ...result, skipped: (result.skipped || 0) + duplicateSkipped }
    },
    options,
  )
}

export async function importExternalAudit(options = {}) {
  const env = options.env || process.env
  const dshHome = options.dshHome || resolveDshHome(env)
  const now = options.now || new Date()
  const days = options.days ?? 30
  const source = options.source || 'all'
  if (!['all', 'opencode', 'siyuan'].includes(source)) {
    throw new AuditImportError(`未知审计来源：${source}（可选 all / opencode / siyuan）`)
  }
  const logDir = resolveAuditDirForCli({
    env,
    dshHome,
    explicit: options.auditDir,
    configured: options.auditDirConfig,
    profile: options.profile,
  })
  const collected = await collectExternalAuditEntries({ ...options, env, now, days, source })
  const allEntries = [...collected.opencode.entries, ...collected.siyuan.entries]
  const counts = { opencode: 0, siyuan: 0 }
  let skipped = 0
  let fresh = []
  let file = null
  let files = []
  const dedupeOptions = {
    env,
    auditDir: options.auditDir,
    auditDirConfig: options.auditDirConfig,
    profile: options.profile,
    dedupe: options.dedupe,
  }
  if (options.write !== false) {
    const locked = withAuditImportLock(
      dshHome,
      () => {
        // 锁内重读已有 entryId，避免并发进程同时读取旧状态后重复追加。
        const first = filterByEntryIds(dshHome, allEntries, dedupeOptions)
        let selected = first.fresh
        let localSkipped = first.skipped
        if (selected.length > 0) {
          // 追加前二次校验：再次读取磁盘 entryId。
          const second = filterByEntryIds(dshHome, selected, dedupeOptions)
          selected = second.fresh
          localSkipped += second.skipped
        }
        let appended = { files: [], file: null, logDir }
        if (selected.length > 0) {
          appended = appendAuditEntriesUnlocked(dshHome, selected, {
            env,
            now,
            profile: options.profile,
            auditDir: options.auditDir,
            auditDirConfig: options.auditDirConfig,
            logDir,
          })
        }
        return { selected, skipped: localSkipped, appended }
      },
      options,
    )
    fresh = locked.selected
    skipped = locked.skipped
    files = locked.appended.files
    file = locked.appended.file
  } else {
    const preview = filterByEntryIds(dshHome, allEntries, dedupeOptions)
    fresh = preview.fresh
    skipped = preview.skipped
  }
  fresh.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  for (const item of fresh) {
    if (Object.prototype.hasOwnProperty.call(counts, item.agent)) counts[item.agent] += 1
  }
  return {
    imported: counts,
    total: fresh.length,
    skipped,
    file,
    files,
    logDir,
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
  const dryRun = Boolean(options.dryRun)
  const result = await importExternalAudit({
    env,
    dshHome,
    now,
    days,
    source: options.source || 'all',
    ...(options.auditDir ? { auditDir: options.auditDir } : {}),
    ...(options.auditDirConfig !== undefined ? { auditDirConfig: options.auditDirConfig } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.dbPath ? { dbPath: options.dbPath } : {}),
    ...(options.sessionsDir ? { sessionsDir: options.sessionsDir } : {}),
    ...(dryRun ? { write: false } : {}),
  })
  stdout.write(`外部会话审计导入（最近 ${days} 天，仅元数据，幂等去重${dryRun ? '，dry-run' : ''}）\n`)
  stdout.write(`OpenCode：${result.sources.opencode.exists ? `新增 ${result.imported.opencode} 条（共扫描 ${result.sources.opencode.count} 条 MemPalace 调用）` : `未找到会话库（${result.sources.opencode.dbPath || '未配置'}），跳过`}\n`)
  stdout.write(`思源：${result.sources.siyuan.exists ? `新增 ${result.imported.siyuan} 条（共扫描 ${result.sources.siyuan.count} 条 MemPalace 调用）` : `未找到会话目录（${result.sources.siyuan.sessionsDir || '未配置'}），跳过`}\n`)
  if (result.skipped > 0) stdout.write(`已存在，跳过 ${result.skipped} 条。\n`)
  if (result.warnings.length > 0) {
    for (const warning of result.warnings) stdout.write(`警告：${warning}\n`)
  }
  if (result.file) stdout.write(`已追加到本地审计：${result.file}\n`)
  if (dryRun) stdout.write('\n[dry-run] 未写入任何本地审计数据。\n')
  stdout.write('说明：只导入时间、工具名、读写类别、门禁映射、结果、耗时与目标 key，不导入参数或对话正文。\n')
  return { ok: true, code: 0, ...result }
}
