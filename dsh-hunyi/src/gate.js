/**
 * 写门禁与审计观察。
 * - tools/pre-execute：只读白名单放行；其余 mcp__mempalace__* 返回 ask；未知工具默认 ask。
 * - tools/result：把最终结果写入本地审计（纯元数据）。
 * 只处理目标前缀内的工具，不干扰其他工具和宿主既有策略。
 */
import { buildAuditEntry } from './audit.js'
import { extractTarget } from './target.js'

export function createGate(options = {}) {
  const prefix = options.prefix || 'mcp__mempalace__'
  const gateEnabled = options.gateEnabled !== false
  const whitelist = options.whitelist
  const audit = options.audit || null
  const logger = options.logger || console
  const now = options.now || (() => Date.now())
  const tracker = new Map()

  const trackerTtlMs = options.trackerTtlMs ?? 10 * 60 * 1000
  const trackerMax = options.trackerMax ?? 500
  let fallbackSeq = 0

  function pruneTracker(at = now()) {
    for (const [key, state] of tracker.entries()) {
      if (at - state.startedAt > trackerTtlMs) tracker.delete(key)
    }
    while (tracker.size > trackerMax) {
      const oldest = tracker.keys().next().value
      if (oldest === undefined) break
      tracker.delete(oldest)
    }
  }

  function trackerKey(exec) {
    if (exec?.callId !== undefined && exec?.callId !== null) return String(exec.callId)
    if (!exec || typeof exec !== 'object') return null
    if (!exec.__hunyiFallbackKey) {
      fallbackSeq += 1
      try {
        Object.defineProperty(exec, '__hunyiFallbackKey', {
          value: `call-${fallbackSeq}`,
          enumerable: false,
          configurable: true,
        })
      } catch {
        return null
      }
    }
    return exec.__hunyiFallbackKey
  }

  function remember(exec, state) {
    if (!audit) return
    const key = trackerKey(exec)
    if (key === null) return
    pruneTracker(state.startedAt)
    tracker.set(key, state)
  }

  async function preExecute(exec, next) {
    const downstream = await next()
    const downstreamKind = downstream && typeof downstream === 'object' && typeof downstream.kind === 'string'
      ? downstream.kind
      : 'allow'
    if (typeof exec?.name !== 'string' || !exec.name.startsWith(prefix)) {
      return downstream
    }

    if (downstreamKind !== 'allow') {
      const startedAt = now()
      remember(exec, {
        kind: 'unknown',
        gate: downstreamKind,
        policy: 'downstream',
        startedAt,
      })
      return downstream
    }

    let classification
    try {
      classification = await whitelist.classify(exec.name)
    } catch (error) {
      logger?.warn?.(`[hunyi] 只读白名单分类失败，按 fail-closed 处理：${error?.message || String(error)}`)
      classification = { readOnly: false, policy: 'fail-closed', version: null }
    }

    const kind = classification.readOnly ? 'read' : 'write'
    const target = extractTarget(exec.name, exec.arguments, prefix)
    const startedAt = now()
    const base = {
      kind,
      policy: classification.policy,
      target,
      whitelistVersion: classification.version || undefined,
      startedAt,
    }

    if (!gateEnabled || classification.readOnly) {
      remember(exec, { ...base, gate: 'allow' })
      return downstream
    }
    if (options.approvalAvailable === false) {
      remember(exec, { ...base, gate: 'deny' })
      return {
        kind: 'deny',
        reason: `hunyi gate: no approval service available; ${exec.name}${target ? ` target=${target}` : ''} denied`,
      }
    }

    remember(exec, { ...base, gate: 'ask' })
    const targetNote = target ? `（目标：${target}）` : ''
    return {
      kind: 'ask',
      reason: `hunyi gate: ${exec.name}${target ? ` target=${target}` : ''}; preview and confirm before modifying MemPalace`,
      displayReason: {
        en: `Hunyi write gate: ${exec.name}${target ? ` (target: ${target})` : ''} may modify MemPalace. Preview and confirm.`,
        'zh-CN': `浑仪写入门禁：${exec.name}${targetNote} 可能修改 MemPalace，请先预览并确认。`,
        zh: `浑仪写入门禁：${exec.name}${targetNote} 可能修改 MemPalace，请先预览并确认。`,
      },
    }
  }

  function observeResult(exec, result) {
    if (!audit) return
    const key = trackerKey(exec)
    if (key === null || !tracker.has(key)) return
    const state = tracker.get(key)
    tracker.delete(key)
    const nowMs = now()
    const entry = buildAuditEntry(exec, result, {
      ...state,
      durationMs: Math.max(0, nowMs - state.startedAt),
    }, { nowMs })
    audit.append(entry)
  }

  return {
    preExecute,
    observeResult,
    pruneTracker,
    get trackerSize() {
      return tracker.size
    },
  }
}
