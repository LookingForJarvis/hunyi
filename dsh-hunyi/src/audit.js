/**
 * 本地审计日志：按月追加 JSONL，只记元数据，不记对话正文/工具参数内容。
 * 默认位置：$DSH_HOME/hunyi/logs/YYYY-MM.jsonl
 */
import { appendFileSync, chmodSync, existsSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { ensurePrivateDir, writePrivateFile } from './fs-util.js'
import { hunyiStateDir, resolveAuditDir, resolveDshHome } from './paths.js'

const FORBIDDEN_ENTRY_KEYS = new Set(['content', 'arguments', 'query', 'prompt', 'messages', 'metadata'])
export const ALLOWED_ENTRY_KEYS = new Set([
  'ts',
  'agent',
  'session',
  'tool',
  'kind',
  'gate',
  'policy',
  'result',
  'errorCode',
  'durationMs',
  'target',
  'whitelistVersion',
  'entryId',
  'imported',
  'incomplete',
])

export function sanitizeAuditEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const out = {}
  for (const key of ALLOWED_ENTRY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(entry, key) && entry[key] !== undefined) out[key] = entry[key]
  }
  if (typeof out.ts !== 'string' || !Number.isFinite(Date.parse(out.ts))) return null
  if (typeof out.tool !== 'string' || !out.tool) return null
  for (const field of ['agent', 'session', 'gate', 'policy', 'result', 'errorCode', 'target', 'whitelistVersion', 'entryId']) {
    if (out[field] !== undefined && out[field] !== null && typeof out[field] !== 'string') return null
  }
  if (out.kind !== undefined && out.kind !== 'read' && out.kind !== 'write' && out.kind !== 'unknown') return null
  if (out.durationMs !== undefined && (typeof out.durationMs !== 'number' || !Number.isFinite(out.durationMs) || out.durationMs < 0)) {
    return null
  }
  if (out.imported !== undefined && typeof out.imported !== 'boolean') return null
  if (out.incomplete !== undefined && typeof out.incomplete !== 'boolean') return null
  return out
}

export function monthKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export function auditFilePath(dir, date = new Date()) {
  return path.join(dir, `${monthKey(date)}.jsonl`)
}

export function classifyOutcome(result) {
  if (!result || !result.isError) return 'ok'
  const code = result?.error?.info?.code
  if (code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH') return 'cancelled'
  if (typeof code === 'string' && code.startsWith('APPROVAL_')) return 'denied'
  return 'error'
}

/**
 * 由工具执行结果和门禁观察状态构造一条审计记录（纯元数据）。
 */
export function buildAuditEntry(exec, result, state, options = {}) {
  const nowMs = options.nowMs ?? Date.now()
  const ts = new Date(nowMs).toISOString()
  const errorCode = result?.error?.info?.code
  const session = exec?.agent?.id === undefined || exec?.agent?.id === null
    ? null
    : String(exec.agent.id)

  const entry = {
    ts,
    agent: options.agent || 'dsh',
    session,
    tool: typeof exec?.name === 'string' ? exec.name : 'unknown',
    kind: state.kind,
    gate: state.gate,
    policy: state.policy,
    result: classifyOutcome(result),
  }

  if (typeof errorCode === 'string' && errorCode) entry.errorCode = errorCode
  if (Number.isFinite(state.durationMs) && state.durationMs >= 0) {
    entry.durationMs = Math.round(state.durationMs)
  }
  if (state.target) entry.target = state.target
  if (state.whitelistVersion) entry.whitelistVersion = state.whitelistVersion
  if (state.incomplete === true) entry.incomplete = true
  return entry
}

export function auditErrorMarkerPath(dshHome) {
  return path.join(hunyiStateDir(dshHome), 'audit-error.json')
}

export class AuditLogger {
  /**
   * @param {object} options
   * @param {string} [options.dir] 显式目录；空则使用 $DSH_HOME/hunyi/logs
   * @param {string} [options.dshHome]
   * @param {() => Date} [options.now]
   * @param {{ error?: Function, warn?: Function }} [options.logger]
   */
  constructor(options = {}) {
    this.dshHome = options.dshHome || resolveDshHome(options.env)
    // 与 CLI 统一：显式 dir 视为插件配置 audit.dir；HUNYI_AUDIT_DIR 可覆盖它。
    this.dir = resolveAuditDir({
      env: options.env || process.env,
      dshHome: this.dshHome,
      explicit: options.explicitDir,
      configured: options.dir,
    })
    this.now = options.now || (() => new Date())
    this.logger = options.logger || console
    this.lastError = null
    this.errorMarker = options.errorMarker || auditErrorMarkerPath(this.dshHome)
  }

  get logDir() {
    return this.dir
  }

  clearErrorMarker() {
    try {
      if (existsSync(this.errorMarker)) unlinkSync(this.errorMarker)
    } catch {
      // 清理失败不影响主流程；marker 只是 doctor 告警的辅助状态。
    }
  }

  writeErrorMarker(date, file, error) {
    try {
      writePrivateFile(
        this.errorMarker,
        `${JSON.stringify({
          at: date.toISOString(),
          file,
          dir: this.dir,
          message: error.message,
        }, null, 2)}\n`,
      )
    } catch {
      // 写入 marker 失败时仍保留显式日志与 lastError。
    }
  }

  append(entry) {
    let date = new Date()
    let file = auditFilePath(this.dir, date)
    try {
      date = this.now()
      file = auditFilePath(this.dir, date)
      const sanitized = sanitizeAuditEntry(entry)
      if (!sanitized) throw new Error('审计记录缺少有效元数据字段')
      const line = `${JSON.stringify(sanitized)}\n`
      ensurePrivateDir(this.dir)
      appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 })
      try {
        chmodSync(file, 0o600)
      } catch {
        // ignore permission tightening failure
      }
      this.lastError = null
      this.clearErrorMarker()
      return { ok: true, file }
    } catch (error) {
      this.lastError = error instanceof Error ? error : new Error(String(error))
      this.writeErrorMarker(date, file, this.lastError)
      const message = `[hunyi] 审计日志写入失败（${file}）：${this.lastError.message}`
      // 显式报错，不静默吞掉；tools/result 观察者不应中断主流程。
      try {
        this.logger?.error?.(message)
      } catch {
        // ignore logger failure
      }
      return { ok: false, file, error: this.lastError }
    }
  }
}

export { FORBIDDEN_ENTRY_KEYS }
