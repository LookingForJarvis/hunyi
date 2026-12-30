/**
 * MemPalace HTTP hub 的极简 MCP 客户端。
 * 只做三件事：健康检查、tools/list（生成写门禁只读白名单）、按需调用工具。
 * 不启动任何 stdio 子进程，不写 palace 数据库。
 */
import { createHash } from 'node:crypto'

export class HubError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'HubError'
    this.code = options.code
    this.status = options.status
  }
}

export async function checkHubHealth({
  healthUrl = 'http://127.0.0.1:8765/healthz',
  timeoutMs = 2000,
  fetchImpl = globalThis.fetch,
} = {}) {
  try {
    const response = await fetchImpl(healthUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const body = (await response.text()).trim()
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}${body ? `: ${body.slice(0, 120)}` : ''}` }
    }
    if (body && body !== 'ok') {
      return { ok: false, error: `healthz 返回异常内容：${body.slice(0, 120)}` }
    }
    return { ok: true, body: body || 'ok' }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) }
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

  let nextId = 1
  let sessionId = null
  let initialized = false
  let initializing = null

  function headers(extra = {}) {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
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
    const result = await sendRequest('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'hunyi', version: '0.1.0' },
    })
    // MCP 生命周期要求初始化后发送 initialized 通知；失败时不影响无状态 hub 的后续读取。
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
    health: () => checkHubHealth({ healthUrl, timeoutMs, fetchImpl }),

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
  let skipped = 0

  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) {
      skipped += 1
      continue
    }
    const fullName = `${prefix}${tool.name}`
    if (tool.annotations && tool.annotations.readOnlyHint === true) {
      readOnly.add(fullName)
    } else {
      write.add(fullName)
    }
  }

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
    allCount: readOnlyNames.length + writeNames.length - 1 + skipped,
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
