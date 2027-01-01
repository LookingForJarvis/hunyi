/**
 * MemPalace Hub 的地址策略与身份匹配（无 I/O，供 config / paths / hub 共用）。
 * 默认只允许本机 loopback；远程 hub 必须显式开启、使用 HTTPS 并携带认证令牌。
 */
export const DEFAULT_HUB_SERVICE_NAME = 'mempalace'

export class HubPolicyError extends Error {
  constructor(message, code = 'HUB_URL_FORBIDDEN') {
    super(message)
    this.name = 'HubPolicyError'
    this.code = code
  }
}

export function isLoopbackHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return false
  if (host === 'localhost' || host === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

export function parseHubUrl(raw, label = 'hub') {
  let url
  try {
    url = new URL(String(raw))
  } catch {
    throw new HubPolicyError(`${label} 地址无效：${raw}`, 'HUB_URL_INVALID')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HubPolicyError(`${label} 必须是 http(s) 地址：${raw}`, 'HUB_URL_INVALID')
  }
  if (url.username || url.password) {
    throw new HubPolicyError(`${label} 地址不能内嵌凭据；请使用认证令牌`, 'HUB_URL_INVALID')
  }
  return url
}

function hasAuthHeader(headers) {
  if (!headers || typeof headers !== 'object') return false
  return Object.entries(headers).some(
    ([key, value]) => key.toLowerCase() === 'authorization' && typeof value === 'string' && value.trim(),
  )
}

/**
 * 校验 hub URL 是否符合连接策略。
 * - 非 loopback 地址默认拒绝；
 * - 远程 hub 必须 allowRemote=true、HTTPS，并配置 token 或 Authorization 头。
 */
export function enforceHubUrlPolicy(raw, options = {}, label = 'hub') {
  const url = parseHubUrl(raw, label)
  const remote = !isLoopbackHostname(url.hostname)
  if (!remote) return { url, remote: false }
  if (options.allowRemote !== true) {
    throw new HubPolicyError(
      `默认只允许本机 loopback MemPalace ${label}（当前：${url.hostname}）；如确需连接远程 hub，请显式开启 allowRemote / HUNYI_ALLOW_REMOTE_HUB=1`,
      'HUB_URL_FORBIDDEN',
    )
  }
  if (url.protocol !== 'https:') {
    throw new HubPolicyError(`远程 ${label} 必须使用 https://（当前：${url.protocol}//${url.hostname}）`, 'HUB_URL_INSECURE')
  }
  const hasToken = typeof options.token === 'string' && options.token.trim()
  if (!hasToken && !hasAuthHeader(options.headers)) {
    throw new HubPolicyError(
      `远程 ${label} 必须配置认证令牌（token / HUNYI_HUB_TOKEN）`,
      'HUB_AUTH_REQUIRED',
    )
  }
  return { url, remote: true }
}

export function hubAuthHeaders(options = {}) {
  const headers = {}
  if (options.headers && typeof options.headers === 'object') {
    for (const [key, value] of Object.entries(options.headers)) {
      if (typeof value === 'string' && value.trim()) headers[key] = value
    }
  }
  const token = options.token === undefined || options.token === null
    ? ''
    : String(options.token).trim()
  if (token && !hasAuthHeader(headers)) headers.Authorization = `Bearer ${token}`
  return headers
}

/**
 * MCP serverInfo.name 与期望服务名匹配（允许 mempalace、mempalace-hub 等带后缀形式）。
 */
export function serviceNameMatches(actual, expected = DEFAULT_HUB_SERVICE_NAME) {
  if (typeof actual !== 'string' || !actual.trim()) return false
  const left = actual.trim().toLowerCase()
  const right = String(expected || '').trim().toLowerCase()
  if (!right) return false
  return left === right || left.startsWith(`${right}-`) || left.startsWith(`${right}_`) || left.startsWith(`${right}.`)
}

/**
 * 从环境变量读取远程 hub 连接策略（默认关闭）。
 */
export function hubPolicyFromEnv(env = process.env) {
  const raw = String(env?.HUNYI_ALLOW_REMOTE_HUB ?? '').trim().toLowerCase()
  const allowRemote = raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
  const token = typeof env?.HUNYI_HUB_TOKEN === 'string' ? env.HUNYI_HUB_TOKEN : ''
  return { allowRemote, token }
}

const CRITICAL_WRITE_VERBS = new Set([
  'add',
  'append',
  'archive',
  'clear',
  'create',
  'delete',
  'drop',
  'edit',
  'forget',
  'import',
  'insert',
  'invalidate',
  'merge',
  'move',
  'patch',
  'purge',
  'put',
  'remove',
  'rename',
  'replace',
  'reset',
  'save',
  'set',
  'store',
  'update',
  'upsert',
  'write',
])

/**
 * 关键写工具静态安全分类：工具名包含写动词时，即使服务端声明 readOnlyHint=true 也强制按写入处理。
 * 这是独立于 MCP 注解的兜底边界，不依赖 hub 自称只读。
 */
export function isCriticalWriteTool(rawName) {
  if (typeof rawName !== 'string') return false
  const normalized = rawName.trim().toLowerCase().replace(/^mcp__[^_]+__/, '')
  if (!normalized) return false
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean)
  return tokens.some((token) => CRITICAL_WRITE_VERBS.has(token))
}
