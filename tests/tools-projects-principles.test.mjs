import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createMockHub, sink } from './helpers/mock-hub.mjs'
import { evaluateTools, formatToolsReport, runToolsCheck, runToolsList } from '../dsh-hunyi/src/tools-check.js'
import { evaluateProjects, formatProjectsReport } from '../dsh-hunyi/src/projects-health.js'
import { runProjectsCheck } from '../dsh-hunyi/src/projects.js'
import { runPrinciplesCheck, runPrinciplesList } from '../dsh-hunyi/src/principles.js'

function toolEntry(name, fields) {
  return { name, fields: { 名称: name, ...fields } }
}

test('evaluateTools 检查必填字段、运维盲区、文档镜像与工程位置', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-tools-check-'))
  const home = path.join(root, 'home')
  mkdirSync(path.join(home, 'software', 'demo'), { recursive: true })
  const env = { HOME: home }
  const entries = [
    toolEntry('正常工具', {
      类别: '命令行',
      用途: '测试',
      调用方式: 'demo --version',
      状态: '在用',
      文档: '/概念笔记(N)/工具/命令行/正常工具',
      工程位置: '~/software/demo',
      初始化: '安装 demo',
      自检: 'demo --version',
      恢复: '重装 demo',
    }),
    toolEntry('缺字段工具', {
      类别: '本地软件',
      用途: '测试',
      状态: '待评估',
      文档: '/概念笔记(N)/工具/本地软件/缺字段工具',
      初始化: '待补',
      自检: '',
      恢复: '待补',
      工程位置: '~/software/missing',
    }),
  ]
  const report = evaluateTools(entries, { env, now: new Date('2026-12-31T00:00:00Z') })
  assert.equal(report.total, 2)
  assert.equal(report.counts.ok, 1)
  assert.equal(report.counts.warn, 0)
  assert.equal(report.counts.fail, 1)
  const bad = report.tools.find((tool) => tool.name === '缺字段工具')
  assert.ok(bad.issues.some((issue) => issue.code === 'missing-field' && issue.message.includes('调用方式')))
  assert.ok(bad.issues.some((issue) => issue.code === 'pending-ops'))
  assert.ok(bad.issues.some((issue) => issue.code === 'missing-path'))
  assert.match(formatToolsReport(report), /浑仪工具体检/)

  const failReport = evaluateTools([toolEntry('空工具', {})], { env })
  assert.equal(failReport.counts.fail, 1)
  assert.equal(failReport.ok, false)

  const homeEnv = { HOME: home }
  const extra = evaluateTools([
    toolEntry('HOME路径工具', { 类别: '命令行', 用途: 'x', 调用方式: 'x', 状态: '在用', 工程位置: '$HOME/software/demo' }),
    toolEntry('说明型位置', { 类别: '本地软件', 用途: 'x', 调用方式: 'x', 状态: '在用', 工程位置: '随桌面端安装，无独立目录' }),
  ], { env: homeEnv })
  assert.ok(!extra.tools[0].issues.some((issue) => issue.code === 'missing-path'))
  assert.ok(extra.tools[1].issues.some((issue) => issue.code === 'unverifiable-location'))
})

test('tools check/list 通过 hub 只读读取 hunyi/tools', async () => {
  const content = `# 浑仪 · 工具注册表\n\n## 工具\n\n### 工具A\n- 名称：工具A\n- 类别：命令行\n- 用途：测试\n- 调用方式：tool-a\n- 状态：在用\n- 文档：/概念笔记(N)/工具/命令行/工具A\n- 初始化：待补\n- 自检：tool-a --version\n- 恢复：待补\n`
  const hub = createMockHub({
    initialDrawers: [{ sourceFile: 'hunyi/tools', room: 'technical', content }],
  })
  const env = { HOME: mkdtempSync(path.join(os.tmpdir(), 'hunyi-tools-cmd-')), DSH_HOME: '', PATH: '/usr/bin:/bin' }
  env.DSH_HOME = path.join(env.HOME, '.dsh')
  const out = sink()
  const result = await runToolsCheck({ env, fetchImpl: hub.fetchImpl, stdout: out, hubUrl: 'http://127.0.0.1:8765' })
  assert.equal(result.ok, true)
  assert.equal(result.report.total, 1)
  assert.match(out.text, /浑仪工具体检/)

  const jsonOut = sink()
  await runToolsCheck({ env, fetchImpl: hub.fetchImpl, stdout: jsonOut, json: true, hubUrl: 'http://127.0.0.1:8765' })
  assert.equal(JSON.parse(jsonOut.text).total, 1)

  const listOut = sink()
  await runToolsList({ env, fetchImpl: hub.fetchImpl, stdout: listOut, category: '命令行', status: '在用', hubUrl: 'http://127.0.0.1:8765' })
  assert.match(listOut.text, /工具A/)
  assert.match(listOut.text, /浑仪工具清单（1\/1）/)
})

test('evaluateProjects 检查进行中上限、下一步/卡点/更新与聚焦建议', () => {
  const now = new Date('2026-12-31T00:00:00Z')
  const entries = [
    { name: '项目1', fields: { 状态: '进行中', 下一步: '做 A', 卡点: '等接口', 最近更新: '2026-12-30' } },
    { name: '项目2', fields: { 状态: '进行中', 下一步: '待补充', 卡点: '无', 最近更新: '2026-01-01' } },
    { name: '项目3', fields: { 状态: '进行中', 下一步: '做 C', 卡点: '无', 最近更新: '2026-12-20' } },
    { name: '项目4', fields: { 状态: '进行中', 下一步: '做 D', 卡点: '无', 最近更新: '2026-12-29' } },
    { name: '已完成', fields: { 状态: '完成' } },
  ]
  const report = evaluateProjects(entries, { now, activeLimit: 3, staleDays: 30 })
  assert.equal(report.total, 5)
  assert.equal(report.activeCount, 4)
  assert.equal(report.counts['进行中'], 4)
  assert.equal(report.counts['完成'], 1)
  assert.ok(report.issues.some((issue) => issue.code === 'too-many-active'))
  assert.equal(report.metrics.missingNext, 1)
  assert.equal(report.metrics.withBlocker, 1)
  assert.equal(report.metrics.stale, 1)
  assert.ok(report.suggestions.some((item) => item.includes('先解决卡点：项目1')))
  assert.ok(report.suggestions.some((item) => item.includes('补全下一步：项目2')))
  assert.ok(report.suggestions.some((item) => item.includes('复核是否继续/归档：项目2')))
  assert.match(formatProjectsReport(report), /聚焦建议/)

  // 正好处于上限且无问题时也有确定性提示，不出现空建议列表
  const healthy = evaluateProjects([
    { name: '项目1', fields: { 状态: '进行中', 下一步: '做 A', 卡点: '无', 最近更新: '2026-12-30' } },
    { name: '项目2', fields: { 状态: '进行中', 下一步: '做 B', 卡点: '无', 最近更新: '2026-12-30' } },
    { name: '项目3', fields: { 状态: '进行中', 下一步: '做 C', 卡点: '无', 最近更新: '2026-12-30' } },
  ], { now, activeLimit: 3, staleDays: 30 })
  assert.equal(healthy.activeCount, 3)
  assert.equal(healthy.suggestions.length, 1)
  assert.match(healthy.suggestions[0], /建议上限内/)
})

test('projects check 通过 hub 只读读取 hunyi/projects', async () => {
  const content = `# 浑仪 · 项目与待办\n\n## 项目\n\n### 项目A\n- 名称：项目A\n- 状态：进行中\n- 下一步：做 A\n- 卡点：无\n- 最近更新：2026-12-31\n`
  const hub = createMockHub({ initialDrawers: [{ sourceFile: 'hunyi/projects', room: 'technical', content }] })
  const env = { HOME: mkdtempSync(path.join(os.tmpdir(), 'hunyi-projects-cmd-')), DSH_HOME: '', PATH: '/usr/bin:/bin' }
  env.DSH_HOME = path.join(env.HOME, '.dsh')
  const out = sink()
  const result = await runProjectsCheck({ env, fetchImpl: hub.fetchImpl, stdout: out, hubUrl: 'http://127.0.0.1:8765' })
  assert.equal(result.ok, true)
  assert.equal(result.report.activeCount, 1)
  assert.match(out.text, /浑仪项目健康/)
})

test('principles check 按固定复查点筛选，待校准信号标注', async () => {
  const content = `# 浑仪 · 原则

## 条目

### P-1 · 原则一
- 原文：先验证再行动
- 出处：思源 /格言
- 可操作表述：先验证再行动
- 偏离信号：待人工校准：出现相反做法时提醒
- 适用复查点：新建项目 / 周回顾

### P-2 · 原则二
- 原文：保持简单
- 出处：思源 /准则
- 可操作表述：保持简单
- 偏离信号：当方案超过 3 个新组件时提醒
- 适用复查点：项目更新
`
  const hub = createMockHub({ initialDrawers: [{ sourceFile: 'hunyi/principles', room: 'technical', content }] })
  const env = { HOME: mkdtempSync(path.join(os.tmpdir(), 'hunyi-principles-cmd-')), DSH_HOME: '', PATH: '/usr/bin:/bin' }
  env.DSH_HOME = path.join(env.HOME, '.dsh')
  const out = sink()
  const review = await runPrinciplesCheck({ env, fetchImpl: hub.fetchImpl, stdout: out, checkpoint: '周回顾', hubUrl: 'http://127.0.0.1:8765' })
  assert.equal(review.matchedCount, 1)
  assert.equal(review.principles[0].name, 'P-1 · 原则一')
  assert.match(out.text, /周回顾（匹配 1\/2 条；待校准 1 条）/)
  assert.match(out.text, /待人工校准/)

  const update = await runPrinciplesCheck({ env, fetchImpl: hub.fetchImpl, stdout: sink(), checkpoint: 'update-project', json: true, hubUrl: 'http://127.0.0.1:8765' })
  assert.equal(update.checkpoint, '项目更新')
  assert.equal(update.principles[0].calibrated, true)

  await assert.rejects(
    () => runPrinciplesCheck({ env, fetchImpl: hub.fetchImpl, stdout: sink(), checkpoint: '乱写', hubUrl: 'http://127.0.0.1:8765' }),
    /需要 --checkpoint/,
  )
  // 给建议不是偏离提醒复查点
  await assert.rejects(
    () => runPrinciplesCheck({ env, fetchImpl: hub.fetchImpl, stdout: sink(), checkpoint: '给建议', hubUrl: 'http://127.0.0.1:8765' }),
    /需要 --checkpoint/,
  )
  const list = await runPrinciplesList({ env, fetchImpl: hub.fetchImpl, stdout: sink(), checkpoint: '新建项目', hubUrl: 'http://127.0.0.1:8765' })
  assert.equal(list.items.length, 1)
})
