function makeResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export function sink() {
  let text = ''
  return {
    write(chunk) {
      text += String(chunk)
      return true
    },
    get text() {
      return text
    },
  }
}

/**
 * 测试用内存 MemPalace MCP stub：支持 healthz、initialize、tools/list、tools/call
 * 的 mempalace_list_drawers / mempalace_add_drawer。
 */
export function createMockHub(options = {}) {
  const drawers = []
  let nextId = 1
  let healthy = options.healthy !== false
  const calls = { add: [], list: [], listTools: 0 }

  for (const item of options.initialDrawers || []) {
    drawers.push({
      drawer_id: item.drawerId || `drawer_seed_${nextId++}`,
      wing: item.wing || 'wing_hunyi',
      room: item.room || 'technical',
      content: String(item.content || ''),
      content_preview: String(item.content || '').slice(0, 200),
      metadata: {
        wing: item.wing || 'wing_hunyi',
        room: item.room || 'technical',
        source_file: item.sourceFile || '',
      },
    })
  }

  const tools = options.tools || [
    { name: 'mempalace_status', annotations: { readOnlyHint: true } },
    { name: 'mempalace_list_drawers', annotations: { readOnlyHint: true } },
    { name: 'mempalace_add_drawer', annotations: { readOnlyHint: false } },
  ]

  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    if (target.endsWith('/healthz')) {
      return new Response(healthy ? 'ok' : 'down', {
        status: healthy ? 200 : 503,
        headers: { 'content-type': 'text/plain' },
      })
    }
    const message = JSON.parse(init.body)
    if (message.method === 'initialize') {
      return makeResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mempalace' } },
      })
    }
    if (message.method === 'notifications/initialized') {
      return new Response(null, { status: 202 })
    }
    if (message.method === 'tools/list') {
      calls.listTools += 1
      return makeResponse({ jsonrpc: '2.0', id: message.id, result: { tools } })
    }
    if (message.method === 'tools/call') {
      const { name, arguments: args } = message.params
      if (name === 'mempalace_list_drawers') {
        calls.list.push(args)
        const filtered = drawers.filter((drawer) => !args.wing || drawer.wing === args.wing)
        const limit = Math.min(args.limit || 20, 100)
        const offset = args.offset || 0
        const page = filtered.slice(offset, offset + limit)
        return makeResponse({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({ drawers: page, total: filtered.length, count: page.length, offset, limit }),
            }],
          },
        })
      }
      if (name === 'mempalace_get_drawer') {
        const drawer = drawers.find((item) => item.drawer_id === args.drawer_id)
        if (!drawer) {
          return makeResponse({
            jsonrpc: '2.0',
            id: message.id,
            result: { isError: true, content: [{ type: 'text', text: 'not found' }] },
          })
        }
        return makeResponse({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({ drawer_id: drawer.drawer_id, content: drawer.content ?? drawer.content_preview, metadata: drawer.metadata }),
            }],
          },
        })
      }
      if (name === 'mempalace_update_drawer') {
        const drawer = drawers.find((item) => item.drawer_id === args.drawer_id)
        if (!drawer) {
          return makeResponse({
            jsonrpc: '2.0',
            id: message.id,
            result: { isError: true, content: [{ type: 'text', text: 'not found' }] },
          })
        }
        drawer.content = String(args.content ?? '')
        drawer.content_preview = drawer.content.slice(0, 200)
        return makeResponse({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ success: true, drawer_id: drawer.drawer_id }) }] },
        })
      }
      if (name === 'mempalace_add_drawer') {
        calls.add.push(args)
        const existing = drawers.find((drawer) => drawer.metadata?.source_file === args.source_file)
        if (existing) {
          return makeResponse({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({ success: true, reason: 'already_exists', drawer_id: existing.drawer_id }),
              }],
            },
          })
        }
        const drawer = {
          drawer_id: `drawer_added_${nextId++}`,
          wing: args.wing,
          room: args.room,
          content: String(args.content ?? ''),
          content_preview: String(args.content || '').slice(0, 200),
          metadata: {
            wing: args.wing,
            room: args.room,
            source_file: args.source_file || '',
            added_by: args.added_by || 'mcp',
          },
        }
        drawers.push(drawer)
        return makeResponse({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ success: true, drawer_id: drawer.drawer_id }) }] },
        })
      }
      return makeResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: { isError: true, content: [{ type: 'text', text: `unknown tool ${name}` }] },
      })
    }
    return makeResponse({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not found' } })
  }

  return {
    fetchImpl,
    drawers,
    calls,
    setHealthy(value) {
      healthy = value
    },
  }
}

/**
 * 仅提供 healthz + MCP initialize/tools/list 的可变策略 hub stub，
 * 用于工具策略指纹与确认后重读测试。
 */
export function createPolicyHubFetch(initialTools = []) {
  let tools = initialTools
  const calls = { health: 0, initialize: 0, list: 0 }
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    if (target.endsWith('/healthz')) {
      calls.health += 1
      return new Response('ok', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      })
    }
    const message = JSON.parse(init.body)
    if (message.method === 'initialize') {
      calls.initialize += 1
      return makeResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mempalace' },
        },
      })
    }
    if (message.method === 'notifications/initialized') {
      return new Response(null, { status: 202 })
    }
    if (message.method === 'tools/list') {
      calls.list += 1
      return makeResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: { tools },
      })
    }
    throw new Error(`unexpected hub method ${message.method}`)
  }
  return {
    fetchImpl,
    calls,
    setTools(next) {
      tools = next
    },
  }
}
