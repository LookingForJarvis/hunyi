import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import {
  buildWhitelist,
  checkHubHealth,
  createHubClient,
  toolResultText,
} from '../dsh-hunyi/src/hub.js'

let server
let baseUrl
let calls = []
let mode = 'json'

before(async () => {
  server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
      return
    }
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404)
      res.end('not found')
      return
    }
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      const message = JSON.parse(body)
      calls.push({ method: message.method, headers: req.headers })
      if (message.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mempalace' } },
        }))
        return
      }
      if (message.method === 'notifications/initialized') {
        res.writeHead(202)
        res.end()
        return
      }
      if (message.method === 'tools/list') {
        const payload = {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            tools: [
              { name: 'read_one', annotations: { readOnlyHint: true } },
              { name: 'read_two' },
              { name: 'write_one', annotations: { readOnlyHint: false } },
            ],
          },
        }
        if (mode === 'sse') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        }
        return
      }
      if (message.method === 'tools/call') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: `called:${message.params.name}` }] },
        }))
        return
      }
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  baseUrl = `http://127.0.0.1:${address.port}`
})

after(() => new Promise((resolve) => server.close(resolve)))

test('checkHubHealth 能识别健康与异常', async () => {
  const ok = await checkHubHealth({ healthUrl: `${baseUrl}/healthz` })
  assert.equal(ok.ok, true)
  const bad = await checkHubHealth({ healthUrl: `${baseUrl}/missing` })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /HTTP 404/)
})

test('createHubClient 完成初始化并读取工具与调用工具', async () => {
  calls = []
  mode = 'json'
  const client = createHubClient({ mcpUrl: `${baseUrl}/mcp`, healthUrl: `${baseUrl}/healthz` })
  const tools = await client.listTools()
  assert.equal(tools.length, 3)
  assert.equal(calls.filter((item) => item.method === 'initialize').length, 1)
  assert.equal(calls.filter((item) => item.method === 'notifications/initialized').length, 1)

  const result = await client.callTool('read_one', { id: 'x' })
  assert.equal(toolResultText(result), 'called:read_one')
  assert.equal(calls.filter((item) => item.method === 'initialize').length, 1)
})

test('createHubClient 支持 SSE 响应', async () => {
  calls = []
  mode = 'sse'
  const client = createHubClient({ mcpUrl: `${baseUrl}/mcp`, healthUrl: `${baseUrl}/healthz` })
  const tools = await client.listTools()
  assert.equal(tools.length, 3)
  mode = 'json'
})

test('hub 不可达时返回可读错误', async () => {
  const client = createHubClient({
    mcpUrl: 'http://127.0.0.1:1/mcp',
    healthUrl: 'http://127.0.0.1:1/healthz',
    timeoutMs: 300,
  })
  const health = await client.health()
  assert.equal(health.ok, false)
  await assert.rejects(() => client.listTools(), /无法连接 MemPalace hub|MCP/)
})

test('buildWhitelist 只信任 readOnlyHint 并自动加入 load_tools', () => {
  const tools = [
    { name: 'search', annotations: { readOnlyHint: true } },
    { name: 'get_drawer', annotations: { readOnlyHint: true } },
    { name: 'update_drawer', annotations: { readOnlyHint: false } },
    { name: 'weird_tool' },
  ]
  const wl = buildWhitelist(tools, { prefix: 'mcp__mempalace__', fetchedAt: '2026-01-01T00:00:00.000Z' })
  assert.deepEqual(wl.readOnly, [
    'mcp__mempalace__get_drawer',
    'mcp__mempalace__load_tools',
    'mcp__mempalace__search',
  ])
  assert.deepEqual(wl.write, [
    'mcp__mempalace__update_drawer',
    'mcp__mempalace__weird_tool',
  ])
  assert.equal(wl.readOnlyCount, 3)
  assert.equal(wl.writeCount, 2)
  assert.match(wl.version, /^[0-9a-f]{12}$/)

  const changed = buildWhitelist(tools, { prefix: 'mcp__mempalace__', fetchedAt: '2026-01-01T00:00:00.000Z' })
  assert.equal(changed.version, wl.version)

  const withNewReadOnly = buildWhitelist(
    [...tools, { name: 'new_read', annotations: { readOnlyHint: true } }],
    { prefix: 'mcp__mempalace__', fetchedAt: '2026-01-01T00:00:00.000Z' },
  )
  assert.notEqual(withNewReadOnly.version, wl.version)
})

test('H-01 buildWhitelist 同名同注解去重，同名注解冲突拒绝更新', () => {
  const deduped = buildWhitelist([
    { name: 'search', annotations: { readOnlyHint: true } },
    { name: 'search', annotations: { readOnlyHint: true } },
    { name: 'update_drawer', annotations: { readOnlyHint: false } },
    { name: 'update_drawer', annotations: { readOnlyHint: false } },
  ], { prefix: 'mcp__mempalace__', fetchedAt: '2026-01-01T00:00:00.000Z' })
  assert.deepEqual(deduped.readOnly, ['mcp__mempalace__load_tools', 'mcp__mempalace__search'])
  assert.deepEqual(deduped.write, ['mcp__mempalace__update_drawer'])
  assert.equal(deduped.readOnlyCount, 2)
  assert.equal(deduped.writeCount, 1)

  const conflictCases = [
    [
      { name: 'mempalace_update_drawer', annotations: { readOnlyHint: true } },
      { name: 'mempalace_update_drawer', annotations: { readOnlyHint: false } },
    ],
    [
      { name: 'mempalace_status' },
      { name: 'mempalace_status', annotations: { readOnlyHint: true } },
    ],
  ]
  for (const tools of conflictCases) {
    assert.throws(
      () => buildWhitelist(tools, { prefix: 'mcp__mempalace__', fetchedAt: '2026-01-01T00:00:00.000Z' }),
      (error) => {
        assert.equal(error.name, 'HubError')
        assert.equal(error.code, 'WHITELIST_CONFLICT')
        assert.match(error.message, /重复名称.*冲突.*拒绝更新白名单/)
        return true
      },
    )
  }
})

test('H-01 buildWhitelist 注解缺失或非 true 归写入，关键写工具覆盖 readOnlyHint', () => {
  const wl = buildWhitelist([
    { name: 'no_annotation' },
    { name: 'explicit_false', annotations: { readOnlyHint: false } },
    { name: 'non_boolean', annotations: { readOnlyHint: 'true' } },
    { name: 'read_only', annotations: { readOnlyHint: true } },
    { name: 'mempalace_update_drawer', annotations: { readOnlyHint: true } },
    { name: 'mempalace_delete_drawer', annotations: { readOnlyHint: true } },
  ], { prefix: 'mcp__mempalace__', fetchedAt: '2026-01-01T00:00:00.000Z' })
  assert.deepEqual(wl.readOnly, ['mcp__mempalace__load_tools', 'mcp__mempalace__read_only'])
  assert.deepEqual(wl.write, [
    'mcp__mempalace__explicit_false',
    'mcp__mempalace__mempalace_delete_drawer',
    'mcp__mempalace__mempalace_update_drawer',
    'mcp__mempalace__no_annotation',
    'mcp__mempalace__non_boolean',
  ])
  for (const name of wl.readOnly) assert.ok(!wl.write.includes(name))
  for (const name of wl.write) assert.ok(!wl.readOnly.includes(name))

  // 只读注解翻转会改变工具策略指纹。
  const before = buildWhitelist([{ name: 'status', annotations: { readOnlyHint: true } }], { prefix: 'mcp__mempalace__' })
  const after = buildWhitelist([{ name: 'status', annotations: { readOnlyHint: false } }], { prefix: 'mcp__mempalace__' })
  assert.notEqual(before.version, after.version)
})

function jsonRpcResponse(payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })
}

test('H-02 非 loopback hub 默认拒绝，远程需显式开启 + HTTPS + 令牌', async () => {
  const blocked = await checkHubHealth({
    healthUrl: 'http://example.com:8765/healthz',
    env: {},
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'HUB_URL_FORBIDDEN')
  assert.match(blocked.error, /默认只允许本机 loopback/)

  const blocked172 = await checkHubHealth({
    healthUrl: 'http://192.168.1.20:8765/healthz',
    env: {},
  })
  assert.equal(blocked172.ok, false)
  assert.equal(blocked172.code, 'HUB_URL_FORBIDDEN')

  assert.throws(
    () => createHubClient({
      mcpUrl: 'http://example.com:8765/mcp',
      healthUrl: 'http://example.com:8765/healthz',
      env: {},
    }),
    /默认只允许本机 loopback/,
  )

  const insecure = await checkHubHealth({
    healthUrl: 'http://example.com:8765/healthz',
    env: { HUNYI_ALLOW_REMOTE_HUB: '1', HUNYI_HUB_TOKEN: 'token' },
  })
  assert.equal(insecure.ok, false)
  assert.equal(insecure.code, 'HUB_URL_INSECURE')

  const noToken = await checkHubHealth({
    healthUrl: 'https://example.com/healthz',
    env: { HUNYI_ALLOW_REMOTE_HUB: '1' },
  })
  assert.equal(noToken.ok, false)
  assert.equal(noToken.code, 'HUB_AUTH_REQUIRED')

  assert.throws(
    () => createHubClient({
      mcpUrl: ['https://', 'user', ':', 'pass', '@', 'example.com/mcp'].join(''),
      healthUrl: 'https://example.com/healthz',
      allowRemote: true,
      token: 'token',
      env: {},
    }),
    /不能内嵌凭据/,
  )
})

test('H-02 远程 hub 使用认证头、校验 healthz 与 MCP serverInfo 身份', async () => {
  const requests = []
  const fetchImpl = async (url, init = {}) => {
    const message = init.body ? JSON.parse(init.body) : null
    requests.push({ url: String(url), headers: init.headers || {}, method: message?.method || init.method })
    if (String(url).endsWith('/healthz')) {
      return new Response(JSON.stringify({ ok: true, service: 'mempalace' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (message?.method === 'initialize') {
      return jsonRpcResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mempalace' } },
      })
    }
    if (message?.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (message?.method === 'tools/list') {
      return jsonRpcResponse({ jsonrpc: '2.0', id: message.id, result: { tools: [] } })
    }
    return new Response(null, { status: 202 })
  }
  const options = {
    healthUrl: 'https://remote.example/healthz',
    mcpUrl: 'https://remote.example/mcp',
    env: { HUNYI_ALLOW_REMOTE_HUB: '1', HUNYI_HUB_TOKEN: 'secret-token' },
    fetchImpl,
  }
  const health = await checkHubHealth(options)
  assert.equal(health.ok, true)
  assert.equal(health.service, 'mempalace')
  assert.ok(requests.length >= 2)
  assert.ok(requests.every((item) => item.headers.Authorization === 'Bearer secret-token'))

  requests.length = 0
  const client = createHubClient({ ...options, env: {}, allowRemote: true, token: 'secret-token' })
  assert.deepEqual(await client.listTools(), [])
  assert.ok(requests.length >= 3)
  assert.ok(requests.every((item) => item.headers.Authorization === 'Bearer secret-token'))

  const wrongIdentity = await checkHubHealth({
    healthUrl: 'http://127.0.0.1:8765/healthz',
    mcpUrl: 'http://127.0.0.1:8765/mcp',
    env: {},
    fetchImpl: async (url, init = {}) => {
      if (String(url).endsWith('/healthz')) return new Response('ok', { status: 200 })
      const message = JSON.parse(init.body)
      return jsonRpcResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-06-18', serverInfo: { name: 'evil-hub' } },
      })
    },
  })
  assert.equal(wrongIdentity.ok, false)
  assert.equal(wrongIdentity.code, 'HUB_IDENTITY_MISMATCH')

  const clientWrong = createHubClient({
    mcpUrl: 'http://127.0.0.1:8765/mcp',
    healthUrl: 'http://127.0.0.1:8765/healthz',
    env: {},
    fetchImpl: async (url, init = {}) => {
      const message = JSON.parse(init.body)
      return jsonRpcResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-06-18', serverInfo: { name: 'evil-hub' } },
      })
    },
  })
  await assert.rejects(() => clientWrong.listTools(), (error) => {
    assert.equal(error.code, 'HUB_IDENTITY_MISMATCH')
    assert.match(error.message, /服务身份不匹配/)
    return true
  })
})

test('H-02 健康检查拒绝空正文、异常内容和伪造 ok', async () => {
  const baseOptions = { healthUrl: 'http://127.0.0.1:8765/healthz', mcpUrl: 'http://127.0.0.1:8765/mcp', env: {} }
  const empty = await checkHubHealth({
    ...baseOptions,
    fetchImpl: async () => new Response('', { status: 200 }),
  })
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'HUB_HEALTH_EMPTY')

  const weird = await checkHubHealth({
    ...baseOptions,
    fetchImpl: async () => new Response('all good', { status: 200 }),
  })
  assert.equal(weird.ok, false)
  assert.equal(weird.code, 'HUB_HEALTH_INVALID')

  const fakeOk = await checkHubHealth({
    ...baseOptions,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/healthz')) return new Response('ok', { status: 200 })
      return new Response('not-mcp', { status: 200, headers: { 'content-type': 'text/plain' } })
    },
  })
  assert.equal(fakeOk.ok, false)
  assert.match(fakeOk.error, /MCP|身份|无效/)

  const weakRemote = await checkHubHealth({
    healthUrl: 'https://remote.example/healthz',
    mcpUrl: 'https://remote.example/mcp',
    allowRemote: true,
    token: 'token',
    env: {},
    fetchImpl: async () => new Response('ok', { status: 200 }),
  })
  assert.equal(weakRemote.ok, false)
  assert.equal(weakRemote.code, 'HUB_HEALTH_WEAK')

  const badDeclared = await checkHubHealth({
    ...baseOptions,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'not-mempalace' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  })
  assert.equal(badDeclared.ok, false)
  assert.equal(badDeclared.code, 'HUB_IDENTITY_MISMATCH')
})

test('H-03 后续请求与 initialized 通知携带协商后的 MCP-Protocol-Version', async () => {
  const seen = []
  const fetchImpl = async (url, init = {}) => {
    const message = JSON.parse(init.body)
    const version = init.headers ? init.headers['MCP-Protocol-Version'] : undefined
    seen.push({ method: message.method, version })
    if (message.method === 'initialize') {
      return jsonRpcResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'mempalace' },
        },
      })
    }
    if (!version || version !== '2025-11-25') {
      return new Response('missing or wrong MCP-Protocol-Version', { status: 400 })
    }
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (message.method === 'tools/list') {
      return jsonRpcResponse({ jsonrpc: '2.0', id: message.id, result: { tools: [] } })
    }
    if (message.method === 'tools/call') {
      return jsonRpcResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: 'ok' }] },
      })
    }
    return new Response(null, { status: 202 })
  }
  const client = createHubClient({
    mcpUrl: 'http://127.0.0.1:8765/mcp',
    healthUrl: 'http://127.0.0.1:8765/healthz',
    fetchImpl,
    env: {},
  })
  assert.deepEqual(await client.listTools(), [])
  const called = await client.callTool('mempalace_status', {})
  assert.equal(toolResultText(called), 'ok')
  assert.equal(seen.find((item) => item.method === 'initialize').version, undefined)
  assert.equal(seen.find((item) => item.method === 'notifications/initialized').version, '2025-11-25')
  assert.deepEqual(
    seen.filter((item) => item.method === 'tools/list').map((item) => item.version),
    ['2025-11-25'],
  )
  assert.equal(seen.find((item) => item.method === 'tools/call').version, '2025-11-25')
})

test('H-03 会话 404 失效后重置并重新协商协议版本', async () => {
  let initCount = 0
  let listCount = 0
  const attempts = []
  const fetchImpl = async (url, init = {}) => {
    const message = JSON.parse(init.body)
    if (message.method === 'initialize') {
      initCount += 1
      const protocolVersion = initCount === 1 ? '2025-06-18' : '2025-11-25'
      return jsonRpcResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'mempalace' } },
      }, { 'mcp-session-id': `session-${initCount}` })
    }
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (message.method === 'tools/list') {
      listCount += 1
      attempts.push({
        version: init.headers['MCP-Protocol-Version'],
        session: init.headers['mcp-session-id'],
      })
      if (listCount === 1) return new Response('session expired', { status: 404 })
      return jsonRpcResponse({ jsonrpc: '2.0', id: message.id, result: { tools: [] } })
    }
    return new Response(null, { status: 202 })
  }
  const client = createHubClient({
    mcpUrl: 'http://127.0.0.1:8765/mcp',
    healthUrl: 'http://127.0.0.1:8765/healthz',
    fetchImpl,
    env: {},
  })
  assert.deepEqual(await client.listTools(), [])
  assert.equal(initCount, 2)
  assert.deepEqual(attempts, [
    { version: '2025-06-18', session: 'session-1' },
    { version: '2025-11-25', session: 'session-2' },
  ])
})
