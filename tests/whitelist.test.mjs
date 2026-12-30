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
