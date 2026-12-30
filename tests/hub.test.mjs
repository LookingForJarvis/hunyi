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
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock' } },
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
