/**
 * hunyi principles check / list：只读读取 hunyi/principles，按三个固定复查点
 * （新建项目 / 项目更新 / 周回顾）筛选相关原则与偏离信号。
 * 给建议不属于偏离提醒复查点，只在用户询问范围内引用相关原则。
 */
import { parseEntries } from './dashboard.js'
import { checkHubHealth, createHubClient } from './hub.js'
import { hubUrls } from './paths.js'
import { findHunyiDrawer, readDrawerContent } from './review.js'

export class PrinciplesError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'PrinciplesError'
  }
}

export const CHECKPOINT_ALIASES = Object.freeze({
  '新建项目': '新建项目',
  'new-project': '新建项目',
  new_project: '新建项目',
  '项目更新': '项目更新',
  'update-project': '项目更新',
  update_project: '项目更新',
  '周回顾': '周回顾',
  review: '周回顾',
  weekly: '周回顾',
})

export function normalizeCheckpoint(value) {
  const text = String(value || '').trim()
  return CHECKPOINT_ALIASES[text] || CHECKPOINT_ALIASES[text.toLowerCase()] || null
}

export function evaluatePrinciples(entries) {
  const checkpoints = ['新建项目', '项目更新', '周回顾']
  const byCheckpoint = Object.fromEntries(checkpoints.map((key) => [key, 0]))
  let uncalibrated = 0
  const items = []
  for (const entry of entries) {
    const fields = entry.fields || {}
    const signal = String(fields['偏离信号'] || '').trim()
    const action = String(fields['可操作表述'] || '').trim()
    const points = String(fields['适用复查点'] || '').trim()
    const isUncalibrated = !signal || signal.startsWith('待人工校准')
    if (isUncalibrated) uncalibrated += 1
    for (const key of checkpoints) {
      if (points.includes(key)) byCheckpoint[key] += 1
    }
    items.push({
      name: entry.name,
      original: String(fields['原文'] || '').trim(),
      source: String(fields['出处'] || '').trim(),
      action,
      signal,
      points,
      calibrated: !isUncalibrated,
    })
  }
  return {
    total: items.length,
    uncalibrated,
    calibrated: items.length - uncalibrated,
    byCheckpoint,
    items,
  }
}

export function filterPrinciplesByCheckpoint(items, checkpoint) {
  const canonical = normalizeCheckpoint(checkpoint)
  if (!canonical) throw new PrinciplesError(`未知复查点：${checkpoint}（可选 新建项目 / 项目更新 / 周回顾）`)
  return items.filter((item) => item.points.includes(canonical))
}

async function readPrinciples(options = {}) {
  const env = options.env || process.env
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const hub = hubUrls(env, options.hubUrl)
  const health = await checkHubHealth({ healthUrl: hub.healthUrl, timeoutMs: 2000, fetchImpl, env })
  if (!health.ok) throw new PrinciplesError(`MemPalace hub 不可用（${hub.healthUrl}）：${health.error}`)
  const client = createHubClient({ mcpUrl: hub.mcpUrl, healthUrl: hub.healthUrl, timeoutMs: 30000, fetchImpl, env })
  const id = await findHunyiDrawer(client, 'hunyi/principles')
  const content = await readDrawerContent(client, id)
  const entries = parseEntries(content, '条目').map((entry) => ({
    name: entry.name,
    fields: entry.fields,
  }))
  return { content, entries, report: evaluatePrinciples(entries) }
}

function formatPrinciple(item) {
  const lines = [
    `- ${item.name}`,
    `  可操作表述：${item.action || item.original || '待补'}`,
    `  偏离信号：${item.signal || '待人工校准'}`,
    `  复查点：${item.points || '未指定'}`,
    ...(item.source ? [`  出处：${item.source}`] : []),
  ]
  return lines.join('\n')
}

export async function runPrinciplesCheck(options = {}) {
  const stdout = options.stdout || process.stdout
  const checkpoint = normalizeCheckpoint(options.checkpoint)
  if (!checkpoint) {
    throw new PrinciplesError(`需要 --checkpoint <新建项目|项目更新|周回顾>（当前：${options.checkpoint || '未提供'}）`)
  }
  const { report } = await readPrinciples(options)
  const matched = filterPrinciplesByCheckpoint(report.items, checkpoint)
  const payload = {
    checkpoint,
    total: report.total,
    uncalibrated: report.uncalibrated,
    matchedCount: matched.length,
    principles: matched,
    note: '每个复查点最多提醒一次；只引用与当前动作相关的原则；待人工校准的偏离信号仅供参考，不作为硬性规则',
  }
  if (options.json) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else {
    stdout.write(`浑仪原则复查点：${checkpoint}（匹配 ${matched.length}/${report.total} 条；待校准 ${report.uncalibrated} 条）\n`)
    stdout.write('提醒约束：每个复查点最多提醒一次，只引用当前动作相关原则；待人工校准信号仅供参考。\n')
    if (matched.length === 0) {
      stdout.write('未找到适用于该复查点的原则。\n')
    } else {
      for (const item of matched) stdout.write(`${formatPrinciple(item)}\n`)
    }
  }
  return { ok: true, code: 0, ...payload }
}

export async function runPrinciplesList(options = {}) {
  const stdout = options.stdout || process.stdout
  const { report } = await readPrinciples(options)
  const checkpoint = options.checkpoint ? normalizeCheckpoint(options.checkpoint) : null
  if (options.checkpoint && !checkpoint) {
    throw new PrinciplesError(`未知复查点：${options.checkpoint}（可选 新建项目 / 项目更新 / 周回顾）`)
  }
  const items = checkpoint ? filterPrinciplesByCheckpoint(report.items, checkpoint) : report.items
  if (options.json) {
    stdout.write(`${JSON.stringify({ ...report, ...(checkpoint ? { checkpoint, items } : {}) }, null, 2)}\n`)
  } else {
    stdout.write(`浑仪原则清单（${items.length}/${report.total} 条；待校准 ${report.uncalibrated} 条）\n`)
    stdout.write(`复查点分布：${Object.entries(report.byCheckpoint).map(([key, value]) => `${key} ${value}`).join(' / ')}\n`)
    for (const item of items) stdout.write(`${formatPrinciple(item)}\n`)
  }
  return { ok: true, code: 0, report, items }
}
