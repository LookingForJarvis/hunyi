/**
 * MemPalace HTTP hub 的极简 MCP 客户端。
 * 只做三件事：健康检查、tools/list（生成写门禁只读白名单）、按需调用工具。
 * 不启动任何 stdio 子进程，不写 palace 数据库。
 */
import { createHash } from 'node:crypto'
import {
  DEFAULT_HUB_SERVICE_NAME,
  enforceHubUrlPolicy,
  hubAuthHeaders,
  hubPolicyFromEnv,
  isCriticalWriteTool,
  serviceNameMatches,
} from './hub-policy.js'

export const MCP_PROTOCOL_VERSION = '2025-06-18'

export class HubError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'HubError'
    this.code = options.code
    this.status = options.status
  }
}

function deriveMcpUrl(healthUrl) {
  try {
    const url = new URL(String(healthUrl))
    if (/\/healthz\/?$/.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\/healthz\/?$/, '/mcp')
    } else {
      url.pathname = '/mcp'
    }
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return null
  }
}

/**
 * 通过 MCP initialize 的 serverInfo.name 验证对端确实是 MemPalace hub，而不是只回 ok 的伪装服务。
 */
async function verifyHubIdentity({ mcpUrl, timeoutMs, fetchImpl, headers, expectedServiceName }) {
  let response
  try {
    response = await fetchImpl(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'hunyi', version: '0.2.0' },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return { ok: false, error: `无法完成 MCP 身份验证（${mcpUrl}）：${error?.message || String(error)}`, code: 'HUB_IDENTITY_UNREACHABLE' }
  }
  let bodyText = ''
  try {
    bodyText = await response.text()
  } catch (error) {
    return { ok: false, error: `读取 MCP 身份验证响应失败：${error?.message || String(error)}`, code: 'HUB_IDENTITY_READ_FAILED' }
  }
  if (!response.ok) {
    return { ok: false, error: `MCP 身份验证请求失败：HTTP ${response.status}`, code: 'HUB_IDENTITY_HTTP_ERROR' }
  }
  let message
  try {
    message = parseRpcResponse(response, bodyText, 1)
  } catch (error) {
    return { ok: false, error: `MCP 身份验证响应无效：${error?.message || String(error)}`, code: 'HUB_IDENTITY_INVALID' }
  }
  if (message.error) {
    return { ok: false, error: `MCP 身份验证失败：${message.error.message || JSON.stringify(message.error)}`, code: 'HUB_IDENTITY_ERROR' }
  }
  const serverName = message.result?.serverInfo?.name
  if (!serviceNameMatches(serverName, expectedServiceName || DEFAULT_HUB_SERVICE_NAME)) {
    return {
      ok: false,
      error: `hub 服务身份不匹配：serverInfo.name=${serverName === undefined ? '缺失' : String(serverName)}（期望 ${expectedServiceName || DEFAULT_HUB_SERVICE_NAME}）`,
      code: 'HUB_IDENTITY_MISMATCH',
    }
  }
  const protocolVersion = typeof message.result?.protocolVersion === 'string' && message.result.protocolVersion.trim()
    ? message.result.protocolVersion.trim()
    : MCP_PROTOCOL_VERSION
  return { ok: true, service: serverName, protocolVersion }
}

export async function checkHubHealth({
  healthUrl = 'http://127.0.0.1:8765/healthz',
  mcpUrl = null,
  timeoutMs = 2000,
  fetchImpl = globalThis.fetch,
  env = process.env,
  allowRemote,
  token,
  headers,
  expectedServiceName = DEFAULT_HUB_SERVICE_NAME,
} = {}) {
  const envPolicy = hubPolicyFromEnv(env)
  const effectiveAllowRemote = allowRemote === undefined ? envPolicy.allowRemote : allowRemote === true
  const effectiveToken = token === undefined ? envPolicy.token : token
  let policy
  try {
    policy = enforceHubUrlPolicy(
      healthUrl,
      { allowRemote: effectiveAllowRemote, token: effectiveToken, headers },
      'hub.healthUrl',
    )
  } catch (error) {
    return { ok: false, error: error?.message || String(error), code: error?.code }
  }
  const requestHeaders = hubAuthHeaders({ token: effectiveToken, headers })
  let body = ''
  try {
    const response = await fetchImpl(healthUrl, {
      method: 'GET',
      headers: requestHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    })
    body = (await response.text()).trim()
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}${body ? `: ${body.slice(0, 120)}` : ''}` }
    }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) }
  }
  if (!body) {
    return { ok: false, error: 'healthz 返回空正文，无法验证服务身份', code: 'HUB_HEALTH_EMPTY' }
  }
  let bodyIdentity = null
  if (body !== 'ok') {
    let parsed
    try {
      parsed = JSON.parse(body)
    } catch {
      return { ok: false, error: `healthz 返回异常内容：${body.slice(0, 120)}`, code: 'HUB_HEALTH_INVALID' }
    }
    const okFlag = parsed && typeof parsed === 'object' && (parsed.ok === true || parsed.status === 'ok' || parsed.status === 'healthy')
    const declared = parsed && typeof parsed === 'object'
      ? (parsed.service ?? parsed.name ?? parsed.server ?? parsed.serverInfo?.name)
      : undefined
    if (declared !== undefined && !serviceNameMatches(declared, expectedServiceName)) {
      return { ok: false, error: `healthz 声明的服务身份不匹配：${String(declared)}`, code: 'HUB_IDENTITY_MISMATCH' }
    }
    if (!okFlag) {
      return { ok: false, error: `healthz 返回异常内容：${body.slice(0, 120)}`, code: 'HUB_HEALTH_INVALID' }
    }
    bodyIdentity = declared ?? null
  } else if (policy.remote) {
    return { ok: false, error: '远程 hub 的 healthz 必须返回可验证身份的 JSON，不能只返回 ok', code: 'HUB_HEALTH_WEAK' }
  }

  const derivedMcpUrl = mcpUrl || deriveMcpUrl(healthUrl)
  if (!derivedMcpUrl) {
    return { ok: false, error: `无法从 healthUrl 推导 MCP 地址：${healthUrl}`, code: 'HUB_URL_INVALID' }
  }
  try {
    enforceHubUrlPolicy(derivedMcpUrl, { allowRemote: effectiveAllowRemote, token: effectiveToken, headers }, 'hub.mcpUrl')
  } catch (error) {
    return { ok: false, error: error?.message || String(error), code: error?.code }
  }
  const identity = await verifyHubIdentity({
    mcpUrl: derivedMcpUrl,
    timeoutMs,
    fetchImpl,
    headers: requestHeaders,
    expectedServiceName,
  })
  if (!identity.ok) return identity
  return {
    ok: true,
    body,
    service: identity.service,
    bodyIdentity,
    protocolVersion: identity.protocolVersion,
  }
}

function parseSseForId(text, expectedId) {
  const events = String(text).split(/\r?\n\r?\n/)
  for (const event of events) {
    const dataLines = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trimStart())
    if (dataLines.length === 0) continue
    const payload = dataLines.join('\n').trim()
    if (!payload) continue
    try {
      const parsed = JSON.parse(payload)
      const candidates = Array.isArray(parsed) ? parsed : [parsed]
      for (const message of candidates) {
        if (message && message.id === expectedId) return message
      }
    } catch {
      // Ignore non-JSON SSE events (for example comments/heartbeats).
    }
  }
  throw new HubError('MCP 响应中未找到匹配的 JSON-RPC 消息', { code: 'INVALID_MCP_RESPONSE' })
}

function parseRpcResponse(response, bodyText, expectedId) {
  const contentType = String(response.headers.get('content-type') || '').toLowerCase()
  if (!bodyText.trim()) {
    throw new HubError('MCP 返回空响应', { code: 'INVALID_MCP_RESPONSE', status: response.status })
  }
  if (contentType.includes('text/event-stream')) {
    return parseSseForId(bodyText, expectedId)
  }
  let parsed
  try {
    parsed = JSON.parse(bodyText)
  } catch (error) {
    throw new HubError('MCP 返回了无法解析的 JSON', {
      code: 'INVALID_MCP_RESPONSE',
      status: response.status,
      cause: error,
    })
  }
  const candidates = Array.isArray(parsed) ? parsed : [parsed]
  const message = candidates.find((item) => item && item.id === expectedId)
  if (!message) {
    throw new HubError('MCP 响应中未找到匹配的 JSON-RPC 消息', {
      code: 'INVALID_MCP_RESPONSE',
      status: response.status,
    })
  }
  return message
}

/**
 * @param {{ mcpUrl?: string, healthUrl?: string, timeoutMs?: number, fetchImpl?: typeof fetch }} options
 */
export function createHubClient(options = {}) {
  const mcpUrl = options.mcpUrl || 'http://127.0.0.1:8765/mcp'
  const healthUrl = options.healthUrl || 'http://127.0.0.1:8765/healthz'
  const timeoutMs = options.timeoutMs ?? 2000
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const env = options.env || process.env
  const envPolicy = hubPolicyFromEnv(env)
  const allowRemote = options.allowRemote === undefined ? envPolicy.allowRemote : options.allowRemote === true
  const token = options.token === undefined ? envPolicy.token : options.token
  const expectedServiceName = options.expectedServiceName || DEFAULT_HUB_SERVICE_NAME
  const extraHeaders = options.headers && typeof options.headers === 'object' ? options.headers : {}

  try {
    enforceHubUrlPolicy(mcpUrl, { allowRemote, token, headers: extraHeaders }, 'hub.mcpUrl')
    enforceHubUrlPolicy(healthUrl, { allowRemote, token, headers: extraHeaders }, 'hub.healthUrl')
  } catch (error) {
    throw new HubError(error?.message || String(error), { code: error?.code, cause: error })
  }
  const authHeaders = hubAuthHeaders({ token, headers: extraHeaders })

  let nextId = 1
  let sessionId = null
  let protocolVersion = null
  let initialized = false
  let initializing = null

  function headers(extra = {}) {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...authHeaders,
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
      ...extra,
    }
  }

  async function postRaw(payload) {
    let response
    try {
      response = await fetchImpl(mcpUrl, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new HubError(`无法连接 MemPalace hub：${error?.message || String(error)}`, {
        code: 'HUB_UNREACHABLE',
        cause: error,
      })
    }
    const headerSession = response.headers.get('mcp-session-id')
    if (headerSession) sessionId = headerSession
    let bodyText = ''
    try {
      bodyText = await response.text()
    } catch (error) {
      throw new HubError('读取 MCP 响应失败', { code: 'HUB_READ_FAILED', cause: error })
    }
    return { response, bodyText }
  }

  async function sendRequest(method, params) {
    const id = nextId
    nextId += 1
    const { response, bodyText } = await postRaw({ jsonrpc: '2.0', id, method, params })
    if (!response.ok) {
      throw new HubError(`MCP 请求失败：HTTP ${response.status}`, {
        code: 'HUB_HTTP_ERROR',
        status: response.status,
      })
    }
    const message = parseRpcResponse(response, bodyText, id)
    if (message.error) {
      const detail = message.error.message || JSON.stringify(message.error)
      throw new HubError(`MCP 错误：${detail}`, {
        code: message.error.code ?? 'MCP_ERROR',
        status: response.status,
      })
    }
    return message.result
  }

  async function initialize() {
    protocolVersion = null
    const result = await sendRequest('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'hunyi', version: '0.2.0' },
    })
    // 校验对端身份：只接受声明为 MemPalace hub 的 MCP 服务，避免直连伪装服务读取工具清单。
    const serverName = result?.serverInfo?.name
    if (!serviceNameMatches(serverName, expectedServiceName)) {
      throw new HubError(
        `hub 服务身份不匹配：serverInfo.name=${serverName === undefined ? '缺失' : String(serverName)}（期望 ${expectedServiceName}）`,
        { code: 'HUB_IDENTITY_MISMATCH' },
      )
    }
    // 使用 initialize 实际协商的版本，而不是永远硬编码请求版本。
    protocolVersion = typeof result?.protocolVersion === 'string' && result.protocolVersion.trim()
      ? result.protocolVersion.trim()
      : MCP_PROTOCOL_VERSION
    // MCP 生命周期要求初始化后发送 initialized 通知（携带协商后的协议版本头）；
    // 失败时不影响无状态 hub 的后续读取。
    try {
      const { response } = await postRaw({ jsonrpc: '2.0', method: 'notifications/initialized' })
      if (!response.ok && response.status !== 202 && response.status !== 204) {
        // 通知不被支持时保留初始化结果，后续真正的请求会暴露服务端错误。
      }
    } catch {
      // 某些服务端对通知直接关闭连接；关键请求仍会给出准确错误。
    }
    return result
  }

  async function ensureInitialized() {
    if (initialized) return
    if (!initializing) {
      initializing = initialize()
        .then((result) => {
          initialized = true
          return result
        })
        .finally(() => {
          initializing = null
        })
    }
    await initializing
  }

  async function request(method, params, options = {}) {
    await ensureInitialized()
    const retryOnSessionExpired = options.retryOnSessionExpired !== false
    try {
      return await sendRequest(method, params)
    } catch (error) {
      // 服务端重启后旧 session 会失效；只对只读请求重试，写调用结果不明时不自动重试。
      if (sessionId && error instanceof HubError && error.status === 404) {
        sessionId = null
        protocolVersion = null
        initialized = false
        if (!retryOnSessionExpired) {
          throw new HubError(
            'MCP session 已失效（写操作结果不明，不自动重试；请先读回确认）',
            { code: 'SESSION_EXPIRED', status: 404, cause: error },
          )
        }
        await ensureInitialized()
        return sendRequest(method, params)
      }
      throw error
    }
  }

  return {
    mcpUrl,
    healthUrl,
    timeoutMs,
    health: () => checkHubHealth({
      healthUrl,
      mcpUrl,
      timeoutMs,
      fetchImpl,
      env,
      allowRemote,
      token,
      headers: extraHeaders,
    }),

    async listTools() {
      const result = await request('tools/list', {})
      if (!result || !Array.isArray(result.tools)) {
        throw new HubError('tools/list 返回格式无效', { code: 'INVALID_TOOL_LIST' })
      }
      return result.tools
    },

    async callTool(name, args = {}) {
      const result = await request('tools/call', { name, arguments: args }, { retryOnSessionExpired: false })
      if (!result || typeof result !== 'object') {
        throw new HubError('tools/call 返回格式无效', { code: 'INVALID_TOOL_RESULT' })
      }
      return result
    },
  }
}

/**
 * 从 hub 实际工具清单生成只读白名单。
 * 只信任 MCP 的 annotations.readOnlyHint === true，不手写工具名单。
 * dsh-mcp-client 的按需加载器 load_tools 不来自 hub，但属于只读工具。
 */
export function buildWhitelist(tools, options = {}) {
  const prefix = options.prefix || 'mcp__mempalace__'
  const fetchedAt = options.fetchedAt || new Date().toISOString()
  if (!Array.isArray(tools)) throw new TypeError('tools 必须是数组')

  const readOnly = new Set([`${prefix}load_tools`])
  const write = new Set()
  const seen = new Map()
  let skipped = 0

  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) {
      skipped += 1
      continue
    }
    const rawName = tool.name.trim()
    const readOnlyHint = tool.annotations && tool.annotations.readOnlyHint === true
    if (!seen.has(rawName)) seen.set(rawName, [])
    seen.get(rawName).push(readOnlyHint)
  }

  const conflicts = []
  for (const [rawName, hints] of seen.entries()) {
    const distinct = new Set(hints)
    if (distinct.size > 1) {
      conflicts.push(rawName)
      continue
    }
    const fullName = `${prefix}${rawName}`
    // 关键写工具独立于 readOnlyHint 强制归入写入集合；任何情况下都不允许双集合重叠。
    const declaredReadOnly = hints[0] === true && !isCriticalWriteTool(rawName)
    if (declaredReadOnly) {
      readOnly.add(fullName)
    } else {
      write.add(fullName)
      readOnly.delete(fullName)
    }
  }

  if (conflicts.length > 0) {
    readOnly.clear()
    write.clear()
    throw new HubError(
      `tools/list 包含重复名称且 readOnlyHint 冲突：${conflicts.sort().join('、')}；拒绝更新白名单`,
      { code: 'WHITELIST_CONFLICT' },
    )
  }
  for (const name of write) readOnly.delete(name)

  const readOnlyNames = [...readOnly].sort()
  const writeNames = [...write].sort()
  const version = createHash('sha256')
    .update(JSON.stringify({ prefix, readOnly: readOnlyNames, write: writeNames }))
    .digest('hex')
    .slice(0, 12)

  return {
    prefix,
    version,
    fetchedAt,
    allCount: readOnlyNames.length + writeNames.length - 1 + skipped + (conflicts.length > 0 ? conflicts.length : 0),
    readOnlyCount: readOnlyNames.length,
    writeCount: writeNames.length,
    skippedCount: skipped,
    readOnly: readOnlyNames,
    write: writeNames,
  }
}

export function toolResultText(result) {
  const content = Array.isArray(result?.content) ? result.content : []
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}
