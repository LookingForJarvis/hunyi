import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { sink } from './helpers/mock-hub.mjs'
import {
  collectAuditEntries,
  formatAuditSummary,
  runReview,
  summarizeAudit,
} from '../dsh-hunyi/src/review.js'
import { runUpgrade } from '../dsh-hunyi/src/upgrade.js'

const SEEDS = {
  'hunyi/core': '# 浑仪 · 核心定义\n\n## 数据索引\n- hunyi/core\n',
  'hunyi/principles': '# 浑仪 · 原则（hunyi/principles）\n\n## 条目\n（暂无经确认的原则条目）\n',
  'hunyi/tools': '# 浑仪 · 工具注册表（hunyi/tools）\n\n## 工具\n\n### 工具A\n- 名称：工具A\n',
  'hunyi/projects': '# 浑仪 · 项目与待办（hunyi/projects）\n\n## 项目\n\n### 项目A\n- 名称：项目A\n- 状态：进行中\n\n### 项目B\n- 名称：项目B\n- 状态：完成\n',
  'hunyi/log': '# 浑仪 · 运行日志摘要（hunyi/log）\n\n## 记录\n（暂无经确认的运行日志摘要）\n',
  'hunyi/review': '# 浑仪 · 周回顾（hunyi/review）\n\n## 记录\n（暂无周回顾记录）\n',
}

function makeFixture(options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-review-'))
  const dshHome = path.join(root, 'dsh')
  const logDir = path.join(dshHome, 'hunyi', 'logs')
  mkdirSync(logDir, { recursive: true })
  const seeds = { ...SEEDS, ...(options.seeds || {}) }
  const drawers = new Map()
  let nextId = 1
  for (const [key, content] of Object.entries(seeds)) {
    const id = `drawer-${nextId++}`
    drawers.set(id, { id, key, content })
  }
  const original = new Map([...drawers.entries()].map(([id, d]) => [id, d.content]))

  if (options.auditLines !== undefined) {
    writeFileSync(path.join(logDir, '2026-12.jsonl'), options.auditLines.join('\n') + '\n')
  }

  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    if (target.endsWith('/healthz')) return new Response('ok', { status: 200 })
    const message = JSON.parse(init.body)
    if (message.method === 'initialize') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: message.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (message.method === 'tools/call') {
      const { name, arguments: args } = message.params
      calls.push({ name, args })
      const reply = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
      if (name === 'mempalace_list_drawers') {
        const list = [...drawers.values()].map((d) => ({
          drawer_id: d.id,
          wing: 'wing_hunyi',
          room: 'technical',
          content_preview: d.content.slice(0, 150),
          metadata: { source_file: d.key, wing: 'wing_hunyi', room: 'technical' },
        }))
        return reply({ content: [{ type: 'text', text: JSON.stringify({ drawers: list, total: list.length }) }] })
      }
      if (name === 'mempalace_get_drawer') {
        const drawer = drawers.get(args.drawer_id)
        if (!drawer) return reply({ isError: true, content: [{ type: 'text', text: 'not found' }] })
        return reply({ content: [{ type: 'text', text: JSON.stringify({ drawer_id: drawer.id, content: drawer.content }) }] })
      }
      if (name === 'mempalace_update_drawer') {
        const drawer = drawers.get(args.drawer_id)
        if (!drawer) return reply({ isError: true, content: [{ type: 'text', text: 'not found' }] })
        drawer.content = args.content
        return reply({ content: [{ type: 'text', text: JSON.stringify({ success: true, drawer_id: drawer.id }) }] })
      }
    }
    throw new Error(`unexpected call ${message.method}`)
  }

  const env = { HOME: root, DSH_HOME: dshHome, PATH: '/usr/bin:/bin' }
  const keyToDrawer = (key) => [...drawers.values()].find((d) => d.key === key)
  return {
    root,
    dshHome,
    logDir,
    env,
    drawers,
    original,
    calls,
    fetchImpl,
    keyToDrawer,
    setDrawer(key, content) {
      keyToDrawer(key).content = content
    },
  }
}

const SAMPLE_AUDIT = [
  JSON.stringify({
    ts: '2026-12-30T10:00:00.000Z', agent: 'dsh', session: 's1',
    tool: 'mcp__mempalace__load_tools', kind: 'read', gate: 'allow', policy: 'readonly', result: 'ok', durationMs: 10,
  }),
  JSON.stringify({
    ts: '2026-12-30T10:01:00.000Z', agent: 'dsh', session: 's1',
    tool: 'mcp__mempalace__mempalace_search', kind: 'read', gate: 'allow', policy: 'readonly', result: 'ok', durationMs: 30, target: 'wing:wing_hunyi',
  }),
  JSON.stringify({
    ts: '2026-12-30T10:02:00.000Z', agent: 'dsh', session: 's1',
    tool: 'mcp__mempalace__mempalace_update_drawer', kind: 'write', gate: 'ask', policy: 'write', result: 'ok', durationMs: 50, target: 'drawer:x',
  }),
  JSON.stringify({
    ts: '2026-12-31T02:00:00.000Z', agent: 'dsh', session: 's2',
    tool: 'mcp__mempalace__mempalace_delete_drawer', kind: 'write', gate: 'ask', policy: 'write', result: 'denied', errorCode: 'APPROVAL_REJECTED', durationMs: 20, target: 'drawer:y',
  }),
  // 超出 7 天范围
  JSON.stringify({
    ts: '2026-12-01T02:00:00.000Z', agent: 'dsh', session: 'old',
    tool: 'mcp__mempalace__mempalace_search', kind: 'read', gate: 'allow', result: 'ok', durationMs: 5,
  }),
]

test('collectAuditEntries / summarizeAudit 只统计时间窗内元数据', () => {
  const fx = makeFixture({ auditLines: SAMPLE_AUDIT })
  const now = new Date(2026, 11, 31, 12, 0, 0)
  const { entries, since } = collectAuditEntries({ dshHome: fx.dshHome, now, days: 7 })
  assert.equal(entries.length, 4)
  const stats = summarizeAudit(entries)
  assert.equal(stats.total, 4)
  assert.equal(stats.read, 2)
  assert.equal(stats.write, 2)
  assert.equal(stats.gate.ask, 2)
  assert.equal(stats.gate.allow, 2)
  assert.equal(stats.result.ok, 3)
  assert.equal(stats.result.denied, 1)
  assert.ok(stats.topTools.some(([name, count]) => name === 'mcp__mempalace__mempalace_search' && count === 1))
  const summary = formatAuditSummary(stats)
  assert.match(summary, /共 4 次/)
  assert.match(summary, /denied 1/)
  assert.ok(since instanceof Date)
})

test('runReview 预览/取消/确认后写入 hunyi/log，并可同时写 review 结论', async () => {
  const fx = makeFixture({ auditLines: SAMPLE_AUDIT })
  const now = new Date(2026, 11, 31, 12, 0, 0)
  const dryOut = sink()
  const dry = await runReview({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 7,
    dryRun: true, stdout: dryOut,
  })
  assert.equal(dry.code, 0)
  assert.equal(dry.changed, false)
  assert.match(dryOut.text, /\[dry-run\]/)
  assert.equal(fx.keyToDrawer('hunyi/log').content, SEEDS['hunyi/log'])

  const cancel = await runReview({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 7,
    confirm: async () => false, stdout: sink(),
  })
  assert.equal(cancel.cancelled, true)
  assert.equal(fx.calls.filter((call) => call.name === 'mempalace_update_drawer').length, 0)

  const applied = await runReview({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 7,
    conclusion: '本周不立新项目，先把浑仪验收收尾', yes: true, stdout: sink(),
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.changed, true)
  assert.equal(fx.calls.filter((call) => call.name === 'mempalace_update_drawer').length, 2)
  assert.ok(applied.backups.length === 2)
  for (const backup of applied.backups) assert.ok(existsSync(backup))

  const logContent = fx.keyToDrawer('hunyi/log').content
  assert.match(logContent, /### 周回顾摘要 · 2026-12-24 ~ 2026-12-31/)
  assert.match(logContent, /共 4 次/)
  assert.match(logContent, /项目状态：进行中 1 \/ 完成 1 \/ 归档 0（共 2 个）/)
  assert.ok(!logContent.includes('（暂无经确认的运行日志摘要）'))

  const reviewContent = fx.keyToDrawer('hunyi/review').content
  assert.match(reviewContent, /### 周回顾 · 2026-12-31/)
  assert.match(reviewContent, /本周不立新项目，先把浑仪验收收尾/)
  assert.ok(!reviewContent.includes('（暂无周回顾记录）'))

  const idempotent = await runReview({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 7,
    conclusion: '本周不立新项目，先把浑仪验收收尾', yes: true, stdout: sink(),
  })
  assert.equal(idempotent.changed, false)

  // 不传 conclusion 时只更新 log；已有手工条目保留
  fx.setDrawer('hunyi/log', `${logContent}\n### 手工日志\n- 内容：保留我\n`)
  const onlyLog = await runReview({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 7,
    conclusion: undefined, yes: true, stdout: sink(),
  })
  assert.equal(onlyLog.changed, false)
  assert.match(fx.keyToDrawer('hunyi/log').content, /### 手工日志/)
})

test('runUpgrade 生成提案只写 hunyi/review，不修改 core/skills/principles', async () => {
  const fx = makeFixture({
    auditLines: SAMPLE_AUDIT,
    seeds: {
      'hunyi/principles': '# 浑仪 · 原则（hunyi/principles）\n\n## 条目\n（暂无经确认的原则条目）\n',
      'hunyi/tools': '# 浑仪 · 工具注册表（hunyi/tools）\n\n## 工具\n（尚未登记工具）\n',
      'hunyi/projects': '# 浑仪 · 项目与待办（hunyi/projects）\n\n## 项目\n（暂无项目）\n',
    },
  })
  const now = new Date(2026, 11, 31, 12, 0, 0)
  const beforeCore = fx.keyToDrawer('hunyi/core').content
  const beforePrinciples = fx.keyToDrawer('hunyi/principles').content
  const out = sink()
  const dry = await runUpgrade({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 30,
    dryRun: true, stdout: out,
  })
  assert.equal(dry.code, 0)
  assert.equal(dry.changed, false)
  assert.ok(dry.proposals.some((item) => item.id === 'principles-empty'))
  assert.ok(dry.proposals.some((item) => item.id === 'review-loop-empty'))
  assert.ok(dry.proposals.some((item) => item.id === 'gate-denied'))
  assert.match(out.text, /只提案/)
  assert.equal(fx.calls.filter((call) => call.name === 'mempalace_update_drawer').length, 0)

  const applied = await runUpgrade({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 30,
    yes: true, stdout: sink(),
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.changed, true)
  assert.equal(fx.calls.filter((call) => call.name === 'mempalace_update_drawer').length, 1)
  const reviewContent = fx.keyToDrawer('hunyi/review').content
  assert.match(reviewContent, /### 升级提案 · 2026-12-31/)
  assert.match(reviewContent, /提案 1/)
  assert.match(reviewContent, /仅提案，未自动修改/)
  assert.match(reviewContent, /差异预览/)
  assert.match(reviewContent, /风险/)
  assert.equal(fx.keyToDrawer('hunyi/core').content, beforeCore)
  assert.equal(fx.keyToDrawer('hunyi/principles').content, beforePrinciples)

  const idempotent = await runUpgrade({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 30,
    yes: true, stdout: sink(),
  })
  assert.equal(idempotent.changed, false)
})
