import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  SUMMARY_STALE_MS,
  buildSnapshot,
  loadSummaryFile,
  normalizeSummary,
  parseEntries,
  renderDashboard,
  runDashboard,
  summaryStaleness,
} from '../dsh-hunyi/src/dashboard.js'
import { sink } from './helpers/mock-hub.mjs'

const SEEDS = {
  'hunyi/core': '# 浑仪 · 核心定义（hunyi/core）v1.3\n',
  'hunyi/tools': '# 浑仪 · 工具注册表（hunyi/tools）\n\n## 工具\n\n### 工具A\n- 名称：工具A\n- 类别：命令行\n- 用途：测试用途\n- 状态：在用\n',
  'hunyi/projects': '# 浑仪 · 项目与待办（hunyi/projects）\n\n## 项目\n\n### 项目A\n- 名称：项目A\n- 状态：进行中\n- 下一步：写测试\n- 卡点：无\n- 最近更新：2026-12-31\n\n### 项目B\n- 名称：项目B\n- 状态：完成\n- 下一步：无\n- 卡点：无\n- 最近更新：2026-12-30\n',
  'hunyi/principles': '# 浑仪 · 原则（hunyi/principles）\n\n## 条目\n\n### P-1 · 原则一\n- 原文：先验证再行动\n- 偏离信号：待人工校准\n',
  'hunyi/log': '# 浑仪 · 运行日志摘要（hunyi/log）\n\n## 记录\n\n### 周回顾摘要 · 2026-12-24 ~ 2026-12-31\n- 时间范围：2026-12-24 ~ 2026-12-31\n',
  'hunyi/review': '# 浑仪 · 周回顾（hunyi/review）\n\n## 记录\n（暂无周回顾记录）\n',
}

function makeFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-dashboard-'))
  const dshHome = path.join(root, 'dsh')
  const drawers = new Map()
  let next = 1
  for (const [key, content] of Object.entries(SEEDS)) {
    const id = `drawer-${next++}`
    drawers.set(id, { id, key, content })
  }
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
      const reply = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
      if (name === 'mempalace_list_drawers') {
        const list = [...drawers.values()].map((d) => ({
          drawer_id: d.id,
          wing: 'wing_hunyi',
          room: 'technical',
          content_preview: d.content.slice(0, 160),
          metadata: { source_file: d.key, wing: 'wing_hunyi', room: 'technical' },
        }))
        return reply({ content: [{ type: 'text', text: JSON.stringify({ drawers: list, total: list.length }) }] })
      }
      if (name === 'mempalace_get_drawer') {
        const drawer = drawers.get(args.drawer_id)
        if (!drawer) return reply({ isError: true, content: [{ type: 'text', text: 'not found' }] })
        return reply({ content: [{ type: 'text', text: JSON.stringify({ drawer_id: drawer.id, content: drawer.content }) }] })
      }
    }
    throw new Error(`unexpected method ${message.method}`)
  }
  const env = { HOME: root, DSH_HOME: dshHome, PATH: '/usr/bin:/bin' }
  return { root, dshHome, env, fetchImpl }
}

test('parseEntries 解析条目字段并过滤占位符', () => {
  const entries = parseEntries(SEEDS['hunyi/projects'], '项目')
  assert.equal(entries.length, 2)
  assert.equal(entries[0].name, '项目A')
  assert.equal(entries[0].fields['状态'], '进行中')
  assert.equal(entries[0].fields['下一步'], '写测试')
  const empty = parseEntries('# 示例\n\n## 记录\n（暂无周回顾记录）\n', '记录')
  assert.equal(empty.length, 0)
})

test('normalizeSummary 校验字段与耗时', () => {
  const summary = normalizeSummary({ summaryDurationMs: 12.4, summary: ' 总结 ', highlights: ['a'], focus: ['b'], risks: [], model: 'test' })
  assert.equal(summary.summaryDurationMs, 12)
  assert.equal(summary.summary, '总结')
  assert.deepEqual(summary.highlights, ['a'])
  assert.throws(() => normalizeSummary({ summaryDurationMs: -1 }), /summaryDurationMs/)
  assert.throws(() => normalizeSummary({ summaryDurationMs: 3600001 }), /超过 1 小时/)
  assert.throws(() => normalizeSummary({ highlights: [1] }), /highlights/)
})

test('renderDashboard 显示看板加载时间 = 大模型总结 + 程序执行，并转义 HTML', () => {
  const html = renderDashboard({
    generatedAt: '2026-12-31T00:00:00.000Z',
    durationMs: 42,
    coreTitle: '浑仪 · 核心定义 <v1.3>',
    tools: [{ name: '工具A', fields: { 类别: '命令行', 用途: '<script>x</script>', 状态: '在用' } }],
    projects: [{ name: '项目<A>', fields: { 状态: '进行中', 下一步: '写测试', 卡点: '无', 最近更新: '2026-12-31' } }],
    principles: [{ name: 'P-1', fields: { 原文: '先验证再行动' } }],
    logs: ['周回顾摘要'],
    reviews: [],
    summary: normalizeSummary({ summaryDurationMs: 1234, summary: '总体正常', highlights: ['要点1'], focus: ['聚焦1'], risks: ['风险1'], model: 'mock-model' }),
    totalDurationMs: 1276,
  })
  assert.match(html, /看板加载时间 1276 ms（大模型总结 1234 ms \+ 程序执行 42 ms）/)
  assert.match(html, /大模型状态总结/)
  assert.match(html, /mock-model/)
  assert.match(html, /总体正常/)
  assert.match(html, /要点1/)
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/)
  assert.ok(!html.includes('<script>x</script>'))
  assert.match(html, /项目&lt;A&gt;/)
})

test('runDashboard 生成 HTML、结构化快照并支持 summary 文件', async () => {
  const fx = makeFixture()
  const out = sink()
  const snapshotFile = path.join(fx.root, 'snapshot.json')
  const output = path.join(fx.root, 'dashboard.html')
  const result = await runDashboard({
    env: fx.env,
    dshHome: fx.dshHome,
    fetchImpl: fx.fetchImpl,
    stdout: out,
    output,
    snapshot: snapshotFile,
    now: new Date('2026-12-31T12:00:00.000Z'),
  })
  assert.equal(result.ok, true)
  assert.ok(existsSync(output))
  assert.ok(existsSync(snapshotFile))
  assert.match(out.text, /看板加载时间/)
  assert.match(out.text, /大模型总结 未提供 0 ms/)
  assert.equal(result.tools.length, 1)
  assert.equal(result.projects.length, 2)
  assert.equal(result.principles.length, 1)
  assert.equal(result.logs.length, 1)
  assert.equal(result.reviews.length, 0)
  const html = readFileSync(output, 'utf8')
  assert.match(html, /浑仪看板/)
  assert.match(html, /项目A/)
  assert.match(html, /进行中 1 \/ 完成 1 \/ 归档 0/)
  assert.match(html, /看板加载时间 \d+ ms（大模型总结 未提供 0 ms \+ 程序执行 \d+ ms）/)
  const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'))
  assert.equal(snapshot.coreTitle, '浑仪 · 核心定义（hunyi/core）v1.3')
  assert.equal(snapshot.counts.tools, 1)
  assert.equal(snapshot.counts.projectStatus['进行中'], 1)
  assert.equal(snapshot.projects[0].next, '写测试')
  assert.ok(!('fields' in snapshot.projects[0]))

  const snapshot2 = buildSnapshot(result)
  assert.equal(snapshot2.principles, 1)

  const summaryFile = path.join(fx.root, 'summary.json')
  writeFileSync(summaryFile, JSON.stringify({
    summaryDurationMs: 777,
    summary: '看板总结正文',
    highlights: ['高亮'],
    model: 'mock',
  }))
  const loaded = loadSummaryFile(summaryFile)
  assert.equal(loaded.summaryDurationMs, 777)
  const withSummary = await runDashboard({
    env: fx.env,
    dshHome: fx.dshHome,
    fetchImpl: fx.fetchImpl,
    stdout: sink(),
    output,
    summaryFile,
    now: new Date('2026-12-31T12:00:00.000Z'),
  })
  assert.ok(withSummary.totalDurationMs >= 777)
  assert.equal(withSummary.totalDurationMs, withSummary.durationMs + 777)
  const html2 = readFileSync(output, 'utf8')
  assert.match(html2, /大模型总结 777 ms/)
  assert.match(html2, /看板总结正文/)

  await assert.rejects(
    () => runDashboard({ env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, stdout: sink(), summaryFile: path.join(fx.root, 'missing.json') }),
    /总结文件不存在/,
  )

  // 默认自动读取 $DSH_HOME/hunyi/state/dashboard-summary.json
  const defaultSummary = path.join(fx.dshHome, 'hunyi', 'state', 'dashboard-summary.json')
  mkdirSync(path.dirname(defaultSummary), { recursive: true })
  writeFileSync(defaultSummary, JSON.stringify({
    summaryDurationMs: 321,
    summary: '默认看板总结',
    highlights: ['默认要点'],
    model: 'mock-default',
    generatedAt: '2026-12-31T11:00:00.000Z',
  }))
  const auto = await runDashboard({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, stdout: sink(), output,
  })
  assert.equal(auto.summary.summary, '默认看板总结')
  assert.equal(auto.totalDurationMs, auto.durationMs + 321)
  const htmlAuto = readFileSync(output, 'utf8')
  assert.match(htmlAuto, /大模型总结 321 ms/)
  assert.match(htmlAuto, /默认看板总结/)
  assert.match(htmlAuto, /总结生成于 2026-12-31T11:00:00\.000Z/)

  const ignoredOut = sink()
  await runDashboard({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, stdout: ignoredOut, output, useDefaultSummary: false,
  })
  assert.match(ignoredOut.text, /大模型总结 未提供 0 ms/)
  assert.ok(!readFileSync(output, 'utf8').includes('默认看板总结'))

  // 默认总结损坏时不阻断看板，仅警告
  writeFileSync(defaultSummary, '{broken')
  const warnOut = sink()
  const degraded = await runDashboard({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, stdout: warnOut, output,
  })
  assert.equal(degraded.summary, null)
  assert.match(degraded.summaryWarning, /默认看板总结无法读取/)
  assert.match(warnOut.text, /警告/)
  assert.match(readFileSync(output, 'utf8'), /浑仪看板/)
})

test('runDashboard --dry-run 不写看板与快照文件', async () => {
  const fx = makeFixture()
  const output = path.join(fx.root, 'dry.html')
  const snapshot = path.join(fx.root, 'dry-snapshot.json')
  const out = sink()
  const result = await runDashboard({
    env: fx.env,
    dshHome: fx.dshHome,
    fetchImpl: fx.fetchImpl,
    stdout: out,
    output,
    snapshot,
    dryRun: true,
    now: new Date('2026-12-31T12:00:00.000Z'),
  })
  assert.equal(result.dryRun, true)
  assert.equal(result.changed, false)
  assert.equal(existsSync(output), false)
  assert.equal(existsSync(snapshot), false)
  assert.match(out.text, /\[dry-run\]/)
  assert.match(out.text, /未写入/)
})

test('看板总结过期提示：超过 7 天标过期，缺 generatedAt 时警告但不阻断', async () => {
  const fx = makeFixture()
  const now = new Date('2026-12-31T12:00:00.000Z')
  const fresh = summaryStaleness({ generatedAt: '2026-12-30T12:00:00.000Z' }, now)
  assert.equal(fresh.staleDays, 0)
  const stale = summaryStaleness({ generatedAt: '2026-12-01T12:00:00.000Z' }, now)
  assert.equal(stale.staleDays, 30)
  assert.ok(SUMMARY_STALE_MS > 0)
  assert.equal(summaryStaleness({}, now).missingGeneratedAt, true)
  assert.equal(summaryStaleness({ generatedAt: 'not-a-date' }, now).invalidGeneratedAt, true)

  const output = path.join(fx.root, 'stale.html')
  const staleFile = path.join(fx.root, 'stale-summary.json')
  writeFileSync(staleFile, JSON.stringify({
    summaryDurationMs: 50,
    summary: '旧总结',
    generatedAt: '2026-12-01T12:00:00.000Z',
  }))
  const staleOut = sink()
  const result = await runDashboard({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, stdout: staleOut, output, summaryFile: staleFile, now,
  })
  assert.equal(result.summaryStale.staleDays, 30)
  assert.match(result.summaryWarning, /已过期 30 天/)
  assert.match(staleOut.text, /警告/)
  const html = readFileSync(output, 'utf8')
  assert.match(html, /总结已过期 30 天/)
  assert.match(html, /旧总结/)

  const noDateFile = path.join(fx.root, 'nodate-summary.json')
  writeFileSync(noDateFile, JSON.stringify({ summaryDurationMs: 10, summary: '无日期' }))
  const noDate = await runDashboard({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, stdout: sink(), output, summaryFile: noDateFile, now,
  })
  assert.match(noDate.summaryWarning, /缺少 generatedAt/)
  assert.match(readFileSync(output, 'utf8'), /总结未标注 generatedAt/)

  const badDateFile = path.join(fx.root, 'baddate-summary.json')
  writeFileSync(badDateFile, JSON.stringify({ summaryDurationMs: 10, summary: '坏日期', generatedAt: 'not-a-date' }))
  const badDateOut = sink()
  const badDate = await runDashboard({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, stdout: badDateOut, output, summaryFile: badDateFile, now,
  })
  assert.match(badDate.summaryWarning, /generatedAt 无法解析/)
  assert.match(badDateOut.text, /警告/)
  assert.match(readFileSync(output, 'utf8'), /generatedAt 无法解析/)
})
