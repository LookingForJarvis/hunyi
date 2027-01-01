import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WhitelistProvider } from '../dsh-hunyi/src/whitelist.js'

const TOOLS = [
  { name: 'search', annotations: { readOnlyHint: true } },
  { name: 'update_drawer', annotations: { readOnlyHint: false } },
]

test('白名单加载后区分只读/写入并缓存', async () => {
  let clock = 0
  let listCalls = 0
  const updates = []
  const provider = new WhitelistProvider({
    client: {
      async listTools() {
        listCalls += 1
        return TOOLS
      },
    },
    now: () => clock,
    ttlMs: 1000,
    onUpdate: (entry) => updates.push(entry),
  })

  const read = await provider.classify('mcp__mempalace__search')
  assert.equal(read.readOnly, true)
  assert.equal(read.policy, 'readonly')
  const write = await provider.classify('mcp__mempalace__update_drawer')
  assert.equal(write.readOnly, false)
  assert.equal(write.policy, 'write')
  assert.equal(listCalls, 1)
  assert.equal(updates.length, 1)

  clock = 500
  await provider.classify('mcp__mempalace__load_tools')
  assert.equal(listCalls, 1)
})

test('刷新失败时保留 last-known-good 白名单', async () => {
  let clock = 0
  let fail = false
  const errors = []
  const provider = new WhitelistProvider({
    client: {
      async listTools() {
        if (fail) throw new Error('hub down')
        return TOOLS
      },
    },
    now: () => clock,
    ttlMs: 100,
    retryMs: 50,
    onError: (error) => errors.push(error.message),
  })
  const first = await provider.classify('mcp__mempalace__search')
  assert.equal(first.readOnly, true)

  fail = true
  clock = 1000
  const stale = await provider.classify('mcp__mempalace__search')
  assert.equal(stale.readOnly, true)
  assert.equal(stale.policy, 'readonly')
  assert.ok(errors.length >= 1)

  // 超过最大 stale 年龄后不再信任旧缓存，写门禁 fail-closed。
  clock = 2000
  const tooStale = await provider.classify('mcp__mempalace__search')
  assert.equal(tooStale.readOnly, false)
  assert.equal(tooStale.policy, 'fail-closed')
})

test('从未加载成功时 fail-closed，但在 retry 冷却期内不重复请求', async () => {
  let clock = 0
  let listCalls = 0
  const provider = new WhitelistProvider({
    client: {
      async listTools() {
        listCalls += 1
        throw new Error('hub down')
      },
    },
    now: () => clock,
    retryMs: 1000,
    onError: () => {},
  })

  const first = await provider.classify('mcp__mempalace__write')
  assert.equal(first.readOnly, false)
  assert.equal(first.policy, 'fail-closed')
  assert.equal(listCalls, 1)

  await provider.classify('mcp__mempalace__write')
  assert.equal(listCalls, 1)

  clock = 1001
  await provider.classify('mcp__mempalace__write')
  assert.equal(listCalls, 2)
})

test('load_tools 即使白名单不可用也视为只读', async () => {
  const provider = new WhitelistProvider({
    client: {
      async listTools() {
        throw new Error('hub down')
      },
    },
    onError: () => {},
  })
  const result = await provider.classify('mcp__mempalace__load_tools')
  assert.equal(result.readOnly, true)
  assert.equal(result.policy, 'readonly')
})

test('H-01 写入集合优先于只读集合，关键写工具静态强制写入', async () => {
  const provider = new WhitelistProvider({
    client: {
      async listTools() {
        return [
          { name: 'mempalace_search_replace', annotations: { readOnlyHint: true } },
          { name: 'mempalace_search', annotations: { readOnlyHint: true } },
        ]
      },
    },
    now: () => 0,
    ttlMs: 100000,
    onError: () => {},
  })
  const forcedWrite = await provider.classify('mcp__mempalace__mempalace_search_replace')
  assert.equal(forcedWrite.readOnly, false)
  assert.equal(forcedWrite.policy, 'write')
  const read = await provider.classify('mcp__mempalace__mempalace_search')
  assert.equal(read.readOnly, true)
  assert.equal(read.policy, 'readonly')

  // 即使白名单对象被污染为同名同时在只读/写入集合，写入集合优先。
  provider.current = {
    version: 'polluted',
    fetchedAt: new Date(0).toISOString(),
    readOnly: ['mcp__mempalace__mempalace_double'],
    write: ['mcp__mempalace__mempalace_double'],
  }
  const both = await provider.classify('mcp__mempalace__mempalace_double')
  assert.equal(both.readOnly, false)
  assert.equal(both.policy, 'write')
})

test('H-01 同名工具注解冲突刷新失败时保留 last-known-good，超过最大 stale 后 fail-closed', async () => {
  let clock = 0
  let conflict = false
  const errors = []
  const provider = new WhitelistProvider({
    client: {
      async listTools() {
        if (conflict) {
          return [
            { name: 'mempalace_search', annotations: { readOnlyHint: true } },
            { name: 'mempalace_search', annotations: { readOnlyHint: false } },
          ]
        }
        return [{ name: 'mempalace_search', annotations: { readOnlyHint: true } }]
      },
    },
    now: () => clock,
    ttlMs: 100,
    maxStaleMs: 1000,
    retryMs: 50,
    onError: (error) => errors.push(error.message),
  })
  const first = await provider.classify('mcp__mempalace__mempalace_search')
  assert.equal(first.readOnly, true)
  assert.equal(first.policy, 'readonly')

  conflict = true
  clock = 1000
  const lkg = await provider.classify('mcp__mempalace__mempalace_search')
  assert.equal(lkg.readOnly, true)
  assert.equal(lkg.policy, 'readonly')
  assert.ok(errors.some((message) => /重复名称.*冲突/.test(message)))

  clock = 5000
  const tooStale = await provider.classify('mcp__mempalace__mempalace_search')
  assert.equal(tooStale.readOnly, false)
  assert.equal(tooStale.policy, 'fail-closed')
})
