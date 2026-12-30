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

  function remember(exec, state) {
    if (!audit) return
    if (exec && exec.callId !== undefined && exec.callId !== null) {
      tracker.set(String(exec.callId), state)
    }
  }

  async function preExecute(exec, next) {
    const downstream = await next()
    if (typeof exec?.name !== 'string' || !exec.name.startsWith(prefix)) {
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

    if (downstream.kind !== 'allow') {
      remember(exec, { ...base, gate: downstream.kind })
      return downstream
    }

    if (!gateEnabled || classification.readOnly) {
      remember(exec, { ...base, gate: 'allow' })
      return downstream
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
    const callId = exec?.callId === undefined || exec?.callId === null ? null : String(exec.callId)
    if (callId === null || !tracker.has(callId)) return
    const state = tracker.get(callId)
    tracker.delete(callId)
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
    get trackerSize() {
      return tracker.size
    },
  }
}
