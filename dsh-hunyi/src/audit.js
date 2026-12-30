/**
 * 本地审计日志：按月追加 JSONL，只记元数据，不记对话正文/工具参数内容。
 * 默认位置：$DSH_HOME/hunyi/logs/YYYY-MM.jsonl
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { auditDirFromConfig, resolveDshHome } from './paths.js'

const FORBIDDEN_ENTRY_KEYS = new Set(['content', 'arguments', 'query', 'prompt', 'messages', 'metadata'])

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
  return entry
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
    this.dshHome = options.dshHome || resolveDshHome()
    this.dir = auditDirFromConfig(this.dshHome, options.dir)
    this.now = options.now || (() => new Date())
    this.logger = options.logger || console
    this.lastError = null
  }

  get logDir() {
    return this.dir
  }

  append(entry) {
    const date = this.now()
    const file = auditFilePath(this.dir, date)
    const line = `${JSON.stringify(entry)}\n`
    try {
      mkdirSync(this.dir, { recursive: true })
      appendFileSync(file, line, 'utf8')
      this.lastError = null
      return { ok: true, file }
    } catch (error) {
      this.lastError = error instanceof Error ? error : new Error(String(error))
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
