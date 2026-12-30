import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { inspectHunyiKeys, planSeedChanges, runInit } from '../dsh-hunyi/src/init.js'
import {
  loadSeeds,
  logicalKeyFromPreview,
  normalizeLogicalKey,
  resolveDrawerKey,
  SEED_KEYS,
} from '../dsh-hunyi/src/seeds.js'
import { createMockHub, sink } from './helpers/mock-hub.mjs'

test('种子定义齐全、顺序从 core 开始且内容非空', () => {
  assert.deepEqual(SEED_KEYS, [
    'hunyi/core',
    'hunyi/skills/personal-toolbox',
    'hunyi/skills/project-agenda',
    'hunyi/skills/hunyi-upgrade',
    'hunyi/principles',
    'hunyi/tools',
    'hunyi/projects',
    'hunyi/log',
    'hunyi/review',
  ])
  const seeds = loadSeeds()
  assert.equal(seeds.length, 9)
  for (const seed of seeds) {
    assert.ok(seed.content.includes(seed.key))
    assert.ok(seed.room === 'core' || seed.room === 'technical')
  }
  const toolsSeed = seeds.find((seed) => seed.key === 'hunyi/tools')
  for (const name of ['思源笔记', '自动记账工具', 'OpenCode', 'dsh（DeepSeek Harness）', 'MemPalace', 'personal-toolbox', 'project-agenda', 'hunyi-upgrade']) {
    assert.ok(toolsSeed.content.includes(`### ${name}`), `tools 种子缺少 ${name}`)
  }
  assert.match(toolsSeed.content, /思源笔记框架/)
  assert.match(toolsSeed.content, /- 文档：\/概念笔记\(N\)\/工具\/本地软件\/思源笔记/)
  assert.match(toolsSeed.content, /- 工程位置：~/)
  assert.match(toolsSeed.content, /- 启动命令：cd ~\/software\/bill-analyzer && \.\/start\.sh/)
  assert.match(toolsSeed.content, /- 个人偏好：/)
  assert.match(toolsSeed.content, /- 升级：/)
  const toolboxSeed = seeds.find((seed) => seed.key === 'hunyi/skills/personal-toolbox')
  assert.match(toolboxSeed.content, /思源笔记本身是一个工具/)
  assert.match(toolboxSeed.content, /个人使用偏好/)
  assert.match(toolboxSeed.content, /工具升级/)
  assert.equal(normalizeLogicalKey('core'), 'hunyi/core')
  assert.equal(normalizeLogicalKey('hunyi/projects'), 'hunyi/projects')
  assert.equal(normalizeLogicalKey('random-source'), null)
})

test('inspectHunyiKeys 归一化旧 core 别名并规划只补缺失 key', async () => {
  const hub = createMockHub({
    initialDrawers: [
      { sourceFile: 'core', room: 'core', content: '# existing core' },
      { sourceFile: 'hunyi/tools', room: 'technical', content: '# existing tools' },
    ],
  })
  const client = {
    async callTool(name, args) {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      const response = await hub.fetchImpl('http://127.0.0.1:8765/mcp', { method: 'POST', body })
      const json = await response.json()
      return json.result
    },
  }
  const inspection = await inspectHunyiKeys(client)
  assert.equal(inspection.existing.get('hunyi/core').length, 1)
  assert.equal(inspection.existing.get('hunyi/tools').length, 1)
  const plan = planSeedChanges(inspection, loadSeeds())
  assert.equal(plan.present.length, 2)
  assert.equal(plan.missing.length, 7)
  assert.ok(!plan.missing.some((seed) => seed.key === 'hunyi/core'))
  assert.ok(!plan.missing.some((seed) => seed.key === 'hunyi/tools'))
})

test('MemPalace 把 source_file 存为 basename 时仍能从正文识别逻辑 key', async () => {
  const hub = createMockHub({
    initialDrawers: [
      {
        sourceFile: 'personal-toolbox',
        room: 'technical',
        content: '# 浑仪 · 共享 Skill：personal-toolbox\n\n> 逻辑 key：`hunyi/skills/personal-toolbox` · v0.1',
      },
    ],
  })
  assert.equal(
    logicalKeyFromPreview('# 浑仪 · 共享 Skill：personal-toolbox\n\n> 逻辑 key：`hunyi/skills/personal-toolbox` · v0.1'),
    'hunyi/skills/personal-toolbox',
  )
  assert.equal(
    resolveDrawerKey({ content_preview: '# 浑仪\n\n> 逻辑 key：`hunyi/projects`', metadata: { source_file: 'projects' } }),
    'hunyi/projects',
  )
  const client = {
    async callTool(name, args) {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      const response = await hub.fetchImpl('http://127.0.0.1:8765/mcp', { method: 'POST', body })
      return (await response.json()).result
    },
  }
  const inspection = await inspectHunyiKeys(client)
  assert.equal(inspection.existing.get('hunyi/skills/personal-toolbox')?.length, 1)
  const plan = planSeedChanges(inspection, loadSeeds())
  assert.ok(!plan.missing.some((seed) => seed.key === 'hunyi/skills/personal-toolbox'))
})

const WRITERS = { available: true, hubCount: 1, stdioCount: 0, ok: true }

test('runInit 只写入缺失 key，保留已有数据并读回校验', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-init-'))
  const hub = createMockHub({ initialDrawers: [{ sourceFile: 'core', room: 'core', content: '# existing core' }] })
  const out = sink()
  const result = await runInit({
    env: { DSH_HOME: temp },
    dshHome: temp,
    hubUrl: 'http://127.0.0.1:8765',
    fetchImpl: hub.fetchImpl,
    stdout: out,
    yes: true,
    writerInspection: WRITERS,
    now: new Date(2026, 0, 1, 0, 0, 0),
  })
  assert.equal(result.ok, true)
  assert.equal(result.wrote, true)
  assert.equal(result.added.length, 8)
  assert.equal(hub.calls.add.length, 8)
  assert.ok(!hub.calls.add.some((args) => args.source_file === 'core'))
  assert.ok(hub.calls.add.some((args) => args.source_file === 'hunyi/skills/personal-toolbox'))
  assert.ok(hub.calls.add.some((args) => args.source_file === 'hunyi/skills/hunyi-upgrade'))
  assert.equal(hub.drawers.length, 9)
  assert.match(out.text, /已存在的 hunyi key/)
  assert.match(out.text, /读回校验/)
  assert.ok(result.receipt && existsSync(result.receipt))
  const receipt = JSON.parse(readFileSync(result.receipt, 'utf8'))
  assert.equal(receipt.added.length, 8)
})

test('runInit dry-run 和未确认时不写入任何数据', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'hunyi-init-dry-'))
  const hub = createMockHub({ initialDrawers: [{ sourceFile: 'core' }] })
  const dry = await runInit({
    env: { DSH_HOME: temp },
    dshHome: temp,
    hubUrl: 'http://127.0.0.1:8765',
    fetchImpl: hub.fetchImpl,
    stdout: sink(),
    yes: true,
    dryRun: true,
    writerInspection: WRITERS,
  })
  assert.equal(dry.ok, true)
  assert.equal(dry.wrote, false)
  assert.equal(hub.calls.add.length, 0)

  const cancel = await runInit({
    env: { DSH_HOME: temp },
    dshHome: temp,
    hubUrl: 'http://127.0.0.1:8765',
    fetchImpl: hub.fetchImpl,
    stdout: sink(),
    confirm: async () => false,
    writerInspection: WRITERS,
  })
  assert.equal(cancel.ok, false)
  assert.equal(cancel.cancelled, true)
  assert.equal(hub.calls.add.length, 0)
})

test('重复 key 不被覆盖且会被标出', async () => {
  const hub = createMockHub({
    initialDrawers: [
      { sourceFile: 'hunyi/tools', drawerId: 'drawer_tools_1' },
      { sourceFile: 'hunyi/tools', drawerId: 'drawer_tools_2' },
    ],
  })
  const client = {
    async callTool(name, args) {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      const response = await hub.fetchImpl('http://127.0.0.1:8765/mcp', { method: 'POST', body })
      return (await response.json()).result
    },
  }
  const inspection = await inspectHunyiKeys(client)
  const plan = planSeedChanges(inspection, loadSeeds())
  assert.equal(plan.duplicates.length, 1)
  assert.equal(plan.duplicates[0].key, 'hunyi/tools')
  assert.ok(!plan.missing.some((seed) => seed.key === 'hunyi/tools'))
})

test('runInit 检测到多个 MemPalace 写者时拒绝继续', async () => {
  const hub = createMockHub({ initialDrawers: [] })
  await assert.rejects(
    () => runInit({
      env: { DSH_HOME: mkdtempSync(path.join(os.tmpdir(), 'hunyi-init-writers-')) },
      hubUrl: 'http://127.0.0.1:8765',
      fetchImpl: hub.fetchImpl,
      stdout: sink(),
      yes: true,
      writerInspection: { available: true, hubCount: 2, stdioCount: 0, ok: false },
    }),
    /检测到多个 MemPalace 写者/,
  )
  assert.equal(hub.calls.add.length, 0)
})

test('hub 不可用时 init 给出明确错误', async () => {
  const hub = createMockHub({ healthy: false })
  await assert.rejects(
    () => runInit({
      env: { DSH_HOME: mkdtempSync(path.join(os.tmpdir(), 'hunyi-init-down-')) },
      hubUrl: 'http://127.0.0.1:8765',
      fetchImpl: hub.fetchImpl,
      stdout: sink(),
      yes: true,
    }),
    /MemPalace hub 不可用/,
  )
})
