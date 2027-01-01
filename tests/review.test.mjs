import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { sink } from './helpers/mock-hub.mjs'
import {
  collectAuditEntries,
  formatAuditSummary,
  mergeAuditEntries,
  runReview,
  summarizeAudit,
} from '../dsh-hunyi/src/review.js'
import {
  applyUpgradeProposals,
  buildLineDiff,
  loadProposalsFile,
  normalizeProposal,
  runUpgrade,
} from '../dsh-hunyi/src/upgrade.js'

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
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mempalace' } },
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
      if (name === 'mempalace_add_drawer') {
        const existing = [...drawers.values()].find((drawer) => drawer.key === args.source_file)
        if (existing) {
          return reply({ content: [{ type: 'text', text: JSON.stringify({ success: true, reason: 'already_exists', drawer_id: existing.id }) }] })
        }
        const id = `drawer-${nextId++}`
        drawers.set(id, { id, key: args.source_file, content: args.content })
        return reply({ content: [{ type: 'text', text: JSON.stringify({ success: true, drawer_id: id }) }] })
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

test('提案文件校验：必需字段、重复 id 与 apply.key 白名单', () => {
  const valid = normalizeProposal({
    id: 'update-core',
    source: 'hunyi/log',
    finding: '发现',
    proposal: '建议',
    diff: '差异',
    risk: '低',
    apply: { key: 'hunyi/core', content: '# 新内容\n' },
  })
  assert.equal(valid.apply.key, 'hunyi/core')
  assert.equal(normalizeProposal({ id: 'skill', source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: 'r', apply: { key: 'hunyi/skills/hunyi-upgrade', content: 'x' } }).apply.key, 'hunyi/skills/hunyi-upgrade')
  assert.throws(() => normalizeProposal({ id: 'bad', source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: 'r', apply: { key: '../etc/passwd', content: 'x' } }), /不在允许范围/)
  assert.throws(() => normalizeProposal({ id: 'bad-key', source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: 'r', apply: { key: 'hunyi/other', content: 'x' } }), /不在允许范围/)
  assert.throws(() => normalizeProposal({ id: 'no-content', source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: 'r', apply: { key: 'hunyi/core', content: '  ' } }), /apply\.content/)
  assert.throws(() => normalizeProposal({ id: 'missing', source: 's' }), /缺少有效字段/)
  assert.throws(() => normalizeProposal({ id: 'bad id!', source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: 'r' }), /只能包含/)
})

test('loadProposalsFile 读取数组或 proposals 对象并拒绝重复 id', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-proposals-'))
  const file = path.join(root, 'proposals.json')
  writeFileSync(file, JSON.stringify({
    proposals: [{ id: 'p1', source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: '低' }],
  }))
  const loaded = loadProposalsFile(file)
  assert.equal(loaded.proposals.length, 1)
  writeFileSync(file, JSON.stringify([
    { id: 'dup', source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: '低' },
    { id: 'dup', source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: '低' },
  ]))
  assert.throws(() => loadProposalsFile(file), /重复/)
  writeFileSync(file, '{broken')
  assert.throws(() => loadProposalsFile(file), /不是有效 JSON/)
  assert.throws(() => loadProposalsFile(path.join(root, 'missing.json')), /无法读取/)
})

test('runUpgrade 合并外部提案并支持 --json 证据输出', async () => {
  const fx = makeFixture({ auditLines: SAMPLE_AUDIT })
  const now = new Date(2026, 11, 31, 12, 0, 0)
  const proposalFile = path.join(fx.root, 'proposals.json')
  writeFileSync(proposalFile, JSON.stringify({
    proposals: [{
      id: 'llm-core-refine',
      source: 'hunyi/log 周回顾 + 原则偏离',
      finding: '核心定义未说明审计导入',
      proposal: '在 hunyi/core 增加审计导入说明',
      diff: 'hunyi/core：新增一行说明',
      risk: '低：只提案，应用前需逐项确认',
      apply: { key: 'hunyi/core', content: `${SEEDS['hunyi/core']}\n- 外部审计通过 hunyi audit import 导入\n` },
    }],
  }))
  const jsonOut = sink()
  const evidence = await runUpgrade({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 30, json: true, proposalFile, stdout: jsonOut,
  })
  assert.equal(evidence.json, true)
  assert.equal(evidence.changed, false)
  const parsed = JSON.parse(jsonOut.text)
  assert.equal(parsed.days, 30)
  assert.equal(parsed.counts.projects, 2)
  assert.ok(parsed.proposals.some((item) => item.id === 'llm-core-refine' && item.apply.key === 'hunyi/core'))
  assert.ok(parsed.proposals.some((item) => item.id === 'principles-empty'))
  assert.equal(fx.calls.filter((call) => call.name === 'mempalace_update_drawer').length, 0)

  const out = sink()
  const applied = await runUpgrade({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 30, proposalFile, dryRun: true, stdout: out,
  })
  assert.equal(applied.proposals[0].id, 'llm-core-refine')
  assert.match(out.text, /合并外部提案：1 条/)
  assert.match(out.text, /可应用目标：hunyi\/core/)
  const wrote = await runUpgrade({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, days: 30, proposalFile, yes: true, stdout: sink(),
  })
  assert.equal(wrote.changed, true)
  assert.match(fx.keyToDrawer('hunyi/review').content, /llm-core-refine/)
  assert.match(fx.keyToDrawer('hunyi/review').content, /可应用目标：hunyi\/core/)
  // 提案阶段不修改规则正文
  assert.equal(fx.keyToDrawer('hunyi/core').content, SEEDS['hunyi/core'])
})

test('buildLineDiff 统计增删行并生成预览', () => {
  const diff = buildLineDiff('a\nb\nc\n', 'a\nB\nc\nd\n')
  assert.equal(diff.added, 2)
  assert.equal(diff.removed, 1)
  assert.equal(diff.unchanged, 2)
  assert.match(diff.preview, /- b/)
  assert.match(diff.preview, /\+ B/)
  assert.match(diff.preview, /\+ d/)
  const truncated = buildLineDiff('a\n', `${'x\n'.repeat(30)}`, { maxLines: 5 })
  assert.equal(truncated.truncated, true)
  assert.match(truncated.preview, /还有 26 行变更/)
})

test('applyUpgradeProposals 逐项确认、备份、读回并在 review 记录应用', async () => {
  const fx = makeFixture({ auditLines: SAMPLE_AUDIT })
  const now = new Date(2026, 11, 31, 12, 0, 0)
  const newCore = `${SEEDS['hunyi/core'].trimEnd()}\n- 新规则：先验证再行动\n`
  const newPrinciples = `${SEEDS['hunyi/principles'].trimEnd()}\n### P-1 · 测试原则\n- 原文：测试\n`
  const proposalFile = path.join(fx.root, 'apply.json')
  writeFileSync(proposalFile, JSON.stringify({
    proposals: [
      {
        id: 'apply-core',
        source: '周回顾',
        finding: '补充规则',
        proposal: '更新核心定义',
        diff: '新增一行',
        risk: '低',
        apply: { key: 'hunyi/core', content: newCore },
      },
      {
        id: 'apply-principles',
        source: '周回顾',
        finding: '补充原则',
        proposal: '更新原则条目',
        diff: '新增一条',
        risk: '中',
        apply: { key: 'hunyi/principles', content: newPrinciples },
      },
      {
        id: 'suggest-only',
        source: '周回顾',
        finding: '仅建议',
        proposal: '人工处理',
        diff: '无',
        risk: '低',
      },
    ],
  }))

  const dryOut = sink()
  const dry = await applyUpgradeProposals({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile, dryRun: true, stdout: dryOut,
  })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.changed, false)
  assert.deepEqual(dry.results.map((item) => item.action), ['would-apply', 'would-apply'])
  assert.match(dryOut.text, /差异：\+1 \/ -0 行/)
  assert.equal(fx.calls.filter((call) => call.name === 'mempalace_update_drawer').length, 0)

  const confirmations = []
  const out = sink()
  const applied = await applyUpgradeProposals({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile, stdout: out,
    confirm: async (question) => {
      confirmations.push(question)
      return confirmations.length === 1
    },
  })
  assert.equal(confirmations.length, 2)
  assert.equal(applied.changed, true)
  assert.deepEqual(applied.results.map((item) => item.action), ['applied', 'declined'])
  assert.equal(fx.keyToDrawer('hunyi/core').content, newCore)
  assert.equal(fx.keyToDrawer('hunyi/principles').content, SEEDS['hunyi/principles'])
  assert.ok(applied.applied[0].backup && existsSync(applied.applied[0].backup))
  assert.match(readFileSync(applied.applied[0].backup, 'utf8'), /核心定义/)
  assert.ok(applied.receipt && existsSync(applied.receipt))
  assert.match(fx.keyToDrawer('hunyi/review').content, /升级提案应用 · 2026-12-31/)
  assert.match(fx.keyToDrawer('hunyi/review').content, /已应用：apply-core → hunyi\/core/)
  assert.equal(applied.reviewRecord.key, 'hunyi/review')
  assert.ok(existsSync(applied.reviewRecord.backup))
  assert.equal(fx.calls.filter((call) => call.name === 'mempalace_update_drawer').length, 2)

  // 指定 --id 应用剩余项；再次应用同一提案为 unchanged
  const second = await applyUpgradeProposals({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile, id: 'apply-principles', yes: true, stdout: sink(),
  })
  assert.equal(second.changed, true)
  assert.equal(fx.keyToDrawer('hunyi/principles').content, newPrinciples)
  // 同日第二次 apply 不应覆盖之前的应用记录
  const reviewAfterSecond = fx.keyToDrawer('hunyi/review').content
  assert.match(reviewAfterSecond, /已应用：apply-core → hunyi\/core/)
  assert.match(reviewAfterSecond, /已应用：apply-principles → hunyi\/principles/)
  const again = await applyUpgradeProposals({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile, id: 'apply-principles', yes: true, stdout: sink(),
  })
  assert.equal(again.changed, false)
  assert.deepEqual(again.results.map((item) => item.action), ['unchanged'])
  await assert.rejects(
    () => applyUpgradeProposals({ env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile: path.join(fx.root, 'none.json'), stdout: sink() }),
    /无法读取/,
  )
  const onlySuggest = path.join(fx.root, 'only-suggest.json')
  writeFileSync(onlySuggest, JSON.stringify([{ id: 's', source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: 'r' }]))
  await assert.rejects(
    () => applyUpgradeProposals({ env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile: onlySuggest, stdout: sink() }),
    /没有带 apply 的提案/,
  )
})

test('applyUpgradeProposals 支持新建 hunyi/skills/<name>、备份不覆盖与 sha256 校验', async () => {
  const fx = makeFixture({
    auditLines: SAMPLE_AUDIT,
    seeds: {
      'hunyi/principles': '# 浑仪 · 原则（hunyi/principles）\n\n## 条目\n（暂无经确认的原则条目）\n',
    },
  })
  const now = new Date(2026, 11, 31, 12, 0, 0)
  const file = path.join(fx.root, 'apply-more.json')
  const sameTargetContent = '# 浑仪 · 原则（hunyi/principles）\n\n## 条目\n\n### P-9 · 新原则\n- 原文：测试\n'
  writeFileSync(file, JSON.stringify({
    proposals: [
      {
        id: 'new-skill',
        source: '测试',
        finding: '新增 skill',
        proposal: '创建新 skill',
        diff: '新增 hunyi/skills/new-skill',
        risk: '低',
        apply: {
          key: 'hunyi/skills/new-skill',
          content: '# 浑仪 · 共享 Skill：new-skill\n\n> 逻辑 key：`hunyi/skills/new-skill`\n',
        },
      },
      {
        id: 'first-principles',
        source: '测试',
        finding: '更新原则',
        proposal: '更新原则条目',
        diff: '新增一条',
        risk: '低',
        apply: { key: 'hunyi/principles', content: sameTargetContent },
      },
      {
        id: 'second-principles',
        source: '测试',
        finding: '再次更新原则',
        proposal: '再次更新原则条目',
        diff: '再新增一条',
        risk: '低',
        apply: { key: 'hunyi/principles', content: `${sameTargetContent}\n### P-10 · 再一条\n- 原文：再次\n` },
      },
    ],
  }))
  const out = sink()
  const result = await applyUpgradeProposals({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile: file, yes: true, stdout: out,
  })
  assert.equal(result.changed, true)
  assert.equal(result.applied.length, 3)
  assert.equal(fx.keyToDrawer('hunyi/skills/new-skill')?.content.includes('new-skill'), true)
  const principleBackups = result.applied
    .filter((item) => item.key === 'hunyi/principles')
    .map((item) => item.backup)
  assert.equal(principleBackups.length, 2)
  assert.notEqual(principleBackups[0], principleBackups[1])
  assert.equal(new Set(principleBackups).size, 2)
  for (const backup of principleBackups) assert.equal(existsSync(backup), true)
  assert.equal(readFileSync(principleBackups[0], 'utf8'), SEEDS['hunyi/principles'])
  assert.match(out.text, /新条目/)

  // sha256 不匹配时中止
  const hashFile = path.join(fx.root, 'apply-hash.json')
  writeFileSync(hashFile, JSON.stringify([{
    id: 'hash-check',
    source: 's',
    finding: 'f',
    proposal: 'p',
    diff: 'd',
    risk: '低',
    apply: { key: 'hunyi/principles', content: '新内容\n', sha256: '0'.repeat(64) },
  }]))
  await assert.rejects(
    () => applyUpgradeProposals({ env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile: hashFile, yes: true, stdout: sink() }),
    /apply\.content 与 apply\.sha256 不匹配/,
  )
})

test('applyUpgradeProposals sha256 校验 apply.content（更新与新建正例 + 逻辑 key 头校验）', async () => {
  const fx = makeFixture()
  const now = new Date(2026, 11, 31, 12, 0, 0)
  const newPrinciples = `${SEEDS['hunyi/principles'].trimEnd()}\n### P-2 · 带哈希\n`
  const newSkill = '# 浑仪 · 共享 Skill：hash-skill\n\n> 逻辑 key：`hunyi/skills/hash-skill`\n'
  const hash = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
  const file = path.join(fx.root, 'apply-sha-positive.json')
  writeFileSync(file, JSON.stringify([
    {
      id: 'update-with-sha',
      source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: '低',
      apply: { key: 'hunyi/principles', content: newPrinciples, sha256: hash(newPrinciples) },
    },
    {
      id: 'create-with-sha',
      source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: '低',
      apply: { key: 'hunyi/skills/hash-skill', content: newSkill, sha256: hash(newSkill) },
    },
  ]))
  const result = await applyUpgradeProposals({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile: file, yes: true, stdout: sink(),
  })
  assert.equal(result.applied.length, 2)
  assert.equal(fx.keyToDrawer('hunyi/principles').content, newPrinciples)
  assert.equal(fx.keyToDrawer('hunyi/skills/hash-skill').content, newSkill)

  // 新建 skill 缺少逻辑 key 头时拒绝（否则 MemPalace basename 存储后无法检索）
  const badSkill = path.join(fx.root, 'apply-no-key.json')
  writeFileSync(badSkill, JSON.stringify([{
    id: 'create-no-header',
    source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: '低',
    apply: { key: 'hunyi/skills/no-header', content: '# 没有逻辑 key 头\n' },
  }]))
  await assert.rejects(
    () => applyUpgradeProposals({ env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile: badSkill, yes: true, stdout: sink() }),
    /逻辑 key/,
  )
  // 新建 skill 的逻辑 key 与目标 key 不一致时拒绝
  const mismatchedSkill = path.join(fx.root, 'apply-mismatch-key.json')
  writeFileSync(mismatchedSkill, JSON.stringify([{
    id: 'create-mismatch',
    source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: '低',
    apply: { key: 'hunyi/skills/skill-a', content: '# 浑仪\n\n> 逻辑 key：`hunyi/skills/skill-b`\n' },
  }]))
  await assert.rejects(
    () => applyUpgradeProposals({ env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile: mismatchedSkill, yes: true, stdout: sink() }),
    /与目标 key 不一致/,
  )

  // 多提案中途失败时写失败回执并保留已应用项
  const partial = path.join(fx.root, 'apply-partial-fail.json')
  writeFileSync(partial, JSON.stringify([
    {
      id: 'first-ok',
      source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: '低',
      apply: { key: 'hunyi/principles', content: `${newPrinciples}\n### P-3 · 已应用\n` },
    },
    {
      id: 'second-fail',
      source: 's', finding: 'f', proposal: 'p', diff: 'd', risk: '低',
      apply: { key: 'hunyi/principles', content: 'x\n', sha256: '0'.repeat(64) },
    },
  ]))
  await assert.rejects(
    () => applyUpgradeProposals({ env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, now, proposalFile: partial, yes: true, stdout: sink() }),
    /失败回执/,
  )
  const receiptsDir = path.join(fx.dshHome, 'hunyi', 'state', 'receipts')
  assert.ok(readdirSync(receiptsDir).some((name) => name.startsWith('upgrade-apply-failed-')))
})

test('mergeAuditEntries 保留多条无 entryId 本地记录，仅按 entryId 去重追加 fresh', () => {
  const base = [
    { ts: '2026-12-31T10:00:00.000Z', tool: 'local-a', kind: 'read' },
    { ts: '2026-12-31T10:01:00.000Z', tool: 'local-b', kind: 'write' },
    { ts: '2026-12-31T10:02:00.000Z', tool: 'imported-1', kind: 'read', entryId: 'e1' },
  ]
  const fresh = [
    { ts: '2026-12-31T10:03:00.000Z', tool: 'imported-2', kind: 'write', entryId: 'e2' },
    { ts: '2026-12-31T10:04:00.000Z', tool: 'imported-dup', kind: 'write', entryId: 'e1' },
  ]
  const merged = mergeAuditEntries(base, fresh)
  assert.equal(merged.length, 4)
  assert.deepEqual(merged.map((entry) => entry.tool), ['local-a', 'local-b', 'imported-1', 'imported-2'])
  assert.equal(merged.some((entry) => entry.tool === 'imported-dup'), false)
})

test('collectAuditEntries 清洗损坏/异常字段行，summarizeAudit 不受原型键污染', () => {
  const fx = makeFixture({
    auditLines: [
      JSON.stringify({ ts: '2026-12-31T10:00:00.000Z', tool: 123, kind: 'read' }),
      JSON.stringify({ ts: '2026-12-31T10:01:00.000Z', tool: 'mcp__mempalace__mempalace_status', kind: 'read', gate: 'constructor', result: 'toString' }),
      '{"ts":"2026-12-31T10:02:00.000Z","tool":"x","kind":"write","gate":"ask","result":"ok","content":"secret"}',
    ],
  })
  const now = new Date('2026-12-31T12:00:00.000Z')
  const collected = collectAuditEntries({ dshHome: fx.dshHome, now, days: 7 })
  assert.equal(collected.entries.length, 2)
  assert.equal(collected.skipped, 1)
  assert.equal('content' in collected.entries[1], false)
  const stats = summarizeAudit(collected.entries)
  assert.equal(stats.gate.ask, 1)
  assert.equal(stats.result.ok, 1)
  assert.match(formatAuditSummary(stats), /高频工具/)
})

test('H-07 summarizeAudit 统计 incomplete 结果并写入摘要', () => {
  const stats = summarizeAudit([
    {
      ts: '2026-12-31T10:00:00.000Z',
      tool: 'mcp__mempalace__mempalace_update_drawer',
      kind: 'write',
      gate: 'ask',
      result: 'incomplete',
      incomplete: true,
      durationMs: 600000,
    },
    {
      ts: '2026-12-31T10:01:00.000Z',
      tool: 'mcp__mempalace__mempalace_search',
      kind: 'read',
      gate: 'allow',
      result: 'ok',
      durationMs: 3,
    },
  ])
  assert.equal(stats.total, 2)
  assert.equal(stats.result.incomplete, 1)
  assert.equal(stats.result.ok, 1)
  assert.match(formatAuditSummary(stats), /incomplete 1/)
})
