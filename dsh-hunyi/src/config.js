/**
 * 浑仪 dsh 插件的默认配置与规范化。
 * 与 index.js 的 Schemastery schema 保持同一组默认值，便于核心逻辑独立测试。
 */

export const POINTER_TEXT = [
  '## 浑仪',
  '规则与状态以 MemPalace `hunyi/*` 为唯一事实源；需要时先读 `hunyi/core`，按索引渐进展开。',
  '触发口令：新建项目、更新项目、周回顾、给建议、浑仪升级、浑仪帮助（工具维护：查工具/登记工具）。',
  '写入 MemPalace 前先预览并得到我确认；不要复制规则正文，不要修改思源或配置文件。',
].join('\n')

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  pointer: Object.freeze({
    enabled: true,
    name: 'hunyi:pointer',
    order: 3050,
  }),
  hub: Object.freeze({
    mcpUrl: 'http://127.0.0.1:8765/mcp',
    healthUrl: 'http://127.0.0.1:8765/healthz',
    timeoutMs: 2000,
    whitelistTtlMs: 300000,
    whitelistRetryMs: 5000,
  }),
  gate: Object.freeze({
    enabled: true,
    targetPrefix: 'mcp__mempalace__',
  }),
  audit: Object.freeze({
    enabled: true,
    dir: '',
  }),
})

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readBool(value, fallback, label) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new TypeError(`${label} 必须是布尔值`)
  return value
}

function readString(value, fallback, label) {
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new TypeError(`${label} 必须是字符串`)
  return value
}

function readNumber(value, fallback, label, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${label} 必须是有限数字`)
  if (integer && !Number.isInteger(value)) throw new TypeError(`${label} 必须是整数`)
  if (value < min || value > max) throw new RangeError(`${label} 超出范围 [${min}, ${max}]`)
  return value
}

function readSection(raw, key) {
  const value = raw[key]
  if (value === undefined) return {}
  if (!isObject(value)) throw new TypeError(`配置项 ${key} 必须是对象`)
  return value
}

/**
 * 规范化并校验配置。缺省值来自 DEFAULT_CONFIG；未知字段会被忽略。
 * @param {unknown} raw 用户/宿主传入的配置
 * @returns 规范化后的配置
 */
export function normalizeConfig(raw = {}) {
  if (raw === undefined || raw === null) raw = {}
  if (!isObject(raw)) throw new TypeError('浑仪配置必须是对象')

  const pointerRaw = readSection(raw, 'pointer')
  const hubRaw = readSection(raw, 'hub')
  const gateRaw = readSection(raw, 'gate')
  const auditRaw = readSection(raw, 'audit')

  const config = {
    enabled: readBool(raw.enabled, DEFAULT_CONFIG.enabled, 'enabled'),
    pointer: {
      enabled: readBool(pointerRaw.enabled, DEFAULT_CONFIG.pointer.enabled, 'pointer.enabled'),
      name: readString(pointerRaw.name, DEFAULT_CONFIG.pointer.name, 'pointer.name'),
      order: readNumber(pointerRaw.order, DEFAULT_CONFIG.pointer.order, 'pointer.order'),
    },
    hub: {
      mcpUrl: readString(hubRaw.mcpUrl, DEFAULT_CONFIG.hub.mcpUrl, 'hub.mcpUrl'),
      healthUrl: readString(hubRaw.healthUrl, DEFAULT_CONFIG.hub.healthUrl, 'hub.healthUrl'),
      timeoutMs: readNumber(hubRaw.timeoutMs, DEFAULT_CONFIG.hub.timeoutMs, 'hub.timeoutMs', {
        min: 100,
        max: 60000,
      }),
      whitelistTtlMs: readNumber(
        hubRaw.whitelistTtlMs,
        DEFAULT_CONFIG.hub.whitelistTtlMs,
        'hub.whitelistTtlMs',
        { min: 0, max: 3600000 },
      ),
      whitelistRetryMs: readNumber(
        hubRaw.whitelistRetryMs,
        DEFAULT_CONFIG.hub.whitelistRetryMs,
        'hub.whitelistRetryMs',
        { min: 0, max: 600000 },
      ),
    },
    gate: {
      enabled: readBool(gateRaw.enabled, DEFAULT_CONFIG.gate.enabled, 'gate.enabled'),
      targetPrefix: readString(gateRaw.targetPrefix, DEFAULT_CONFIG.gate.targetPrefix, 'gate.targetPrefix'),
    },
    audit: {
      enabled: readBool(auditRaw.enabled, DEFAULT_CONFIG.audit.enabled, 'audit.enabled'),
      dir: readString(auditRaw.dir, DEFAULT_CONFIG.audit.dir, 'audit.dir'),
    },
  }

  if (!config.pointer.name.trim()) throw new Error('pointer.name 不能为空')
  if (!config.hub.mcpUrl.startsWith('http://') && !config.hub.mcpUrl.startsWith('https://')) {
    throw new Error('hub.mcpUrl 必须是 http(s) 地址')
  }
  if (!config.hub.healthUrl.startsWith('http://') && !config.hub.healthUrl.startsWith('https://')) {
    throw new Error('hub.healthUrl 必须是 http(s) 地址')
  }
  if (!config.gate.targetPrefix.endsWith('__')) {
    throw new Error('gate.targetPrefix 应以 "__" 结尾，例如 mcp__mempalace__')
  }

  return config
}
