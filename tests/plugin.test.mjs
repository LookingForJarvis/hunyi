import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { POINTER_TEXT } from '../dsh-hunyi/src/config.js'
import { WhitelistProvider } from '../dsh-hunyi/src/whitelist.js'
import { applyHunyiPlugin } from '../dsh-hunyi/src/plugin.js'

const TOOLS = [
  { name: 'mempalace_search', annotations: { readOnlyHint: true } },
  { name: 'mempalace_update_drawer', annotations: { readOnlyHint: false } },
]

function createMockContext() {
  const sections = []
  const handlers = new Map()
  const logs = { info: [], warn: [], error: [] }
  return {
    sections,
    handlers,
    logs,
    ctx: {
      systemPrompt: {
        section(section) {
          sections.push(section)
          return () => {}
        },
      },
      on(event, handler) {
        handlers.set(event, handler)
        return () => {}
      },
      logger: {
        info: (m) => logs.info.push(m),
        warn: (m) => logs.warn.push(m),
        error: (m) => logs.error.push(m),
      },
    },
  }
}

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

test('applyHunyiPlugin 注入 5 行入口指针（含浑仪帮助动作）并注册门禁/审计', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-plugin-'))
  const { ctx, sections, handlers, logs } = createMockContext()
  const hub = { async listTools() { return TOOLS } }

  const service = applyHunyiPlugin(ctx, {}, { dshHome: temp, hub, env: {} })
  assert.ok(service)
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'hunyi:pointer')
  assert.equal(sections[0].order, 3050)
  assert.equal(sections[0].text, POINTER_TEXT)
  assert.equal(sections[0].text.split('\n').length, 5)
  assert.ok(sections[0].text.split('\n').length <= 5)
  assert.match(sections[0].text, /浑仪帮助：加载 `hunyi` skill 直接回答/)
  assert.match(sections[0].text, /不可用时读 `hunyi\/core`；不执行 CLI、不写入/)
  assert.ok(handlers.has('tools/pre-execute'))
  assert.ok(handlers.has('tools/result'))
  assert.ok(logs.info.some((line) => line.includes('[hunyi] loaded')))

  await wait()
  assert.equal(existsSync(path.join(temp, 'hunyi', 'state', 'whitelist.json')), true)
  const cache = JSON.parse(readFileSync(path.join(temp, 'hunyi', 'state', 'whitelist.json'), 'utf8'))
  assert.match(cache.version, /^[0-9a-f]{12}$/)
  assert.ok(cache.readOnly.includes('mcp__mempalace__mempalace_search'))
  assert.ok(cache.write.includes('mcp__mempalace__mempalace_update_drawer'))
  assert.ok(cache.readOnly.includes('mcp__mempalace__load_tools'))

  const preExecute = handlers.get('tools/pre-execute')
  const resultHandler = handlers.get('tools/result')

  const readExec = {
    callId: 'read-1',
    name: 'mcp__mempalace__mempalace_search',
    arguments: { query: '秘密查询' },
    agent: { id: 's1' },
  }
  assert.deepEqual(await preExecute(readExec, async () => ({ kind: 'allow' })), { kind: 'allow' })
  resultHandler(readExec, { isError: false })

  const writeExec = {
    callId: 'write-1',
    name: 'mcp__mempalace__mempalace_update_drawer',
    arguments: { drawer_id: 'drawer_x', content: '秘密正文' },
    agent: { id: 's1' },
  }
  const decision = await preExecute(writeExec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'ask')
  resultHandler(writeExec, { isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } })

  const auditFile = path.join(temp, 'hunyi', 'logs', `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}.jsonl`)
  const lines = readFileSync(auditFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].kind, 'read')
  assert.equal(lines[0].gate, 'allow')
  assert.equal(lines[1].kind, 'write')
  assert.equal(lines[1].gate, 'ask')
  assert.equal(lines[1].result, 'denied')
  assert.ok(!JSON.stringify(lines).includes('秘密查询'))
  assert.ok(!JSON.stringify(lines).includes('秘密正文'))
})

test('hub 离线时插件仍加载，白名单 fail-closed 且不写缓存', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-plugin-offline-'))
  const { ctx, sections, handlers, logs } = createMockContext()
  const hub = {
    async listTools() {
      throw new Error('hub offline')
    },
  }
  const service = applyHunyiPlugin(ctx, {}, { dshHome: temp, hub, env: {} })
  assert.ok(service)
  assert.equal(sections.length, 1)
  await wait()
  assert.ok(logs.warn.some((line) => line.includes('读取 hub 工具清单失败')))
  assert.equal(existsSync(path.join(temp, 'hunyi', 'state', 'whitelist.json')), false)

  const preExecute = handlers.get('tools/pre-execute')
  const decision = await preExecute(
    { callId: 'c1', name: 'mcp__mempalace__mempalace_search', arguments: {} },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(decision.kind, 'ask')
})

test('关闭可见配置后不注入指针，但仍可单独启用审计', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-plugin-config-'))
  const { ctx, sections, handlers } = createMockContext()
  const whitelist = new WhitelistProvider({
    client: { async listTools() { return TOOLS } },
    onError: () => {},
  })
  await whitelist.refresh()
  applyHunyiPlugin(
    ctx,
    { pointer: { enabled: false }, gate: { enabled: false }, audit: { enabled: true } },
    { dshHome: temp, hub: { async listTools() { return TOOLS } }, whitelist, env: {} },
  )
  assert.equal(sections.length, 0)
  assert.ok(handlers.has('tools/pre-execute'))
  assert.ok(handlers.has('tools/result'))
})
