/**
 * hunyi review：从本地 dsh 审计 JSONL 汇总元数据，生成候选周回顾摘要，
 * 预览 + 确认后写入 hunyi/log；可选 --conclusion 同步写入 hunyi/review。
 * 只读审计元数据，不读取/输出对话正文；写入后读回校验。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { importExternalAudit } from './audit-import.js'
import { confirmAction } from './confirm.js'
import { checkHubHealth, createHubClient } from './hub.js'
import { parseToolJson, writeReceipt } from './init.js'
import { hunyiStateDir, hubUrls, resolveDshHome } from './paths.js'
import { resolveDrawerKey } from './seeds.js'

export class ReviewError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'ReviewError'
  }
}

export function formatLocalDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function collectAuditEntries(options = {}) {
  const dshHome = options.dshHome || resolveDshHome(options.env)
  const now = options.now || new Date()
  const days = options.days ?? 7
  const logDir = path.resolve(path.join(dshHome, 'hunyi', 'logs'))
  const since = new Date(now.getTime() - days * 86400000)
  const entries = []
  if (!existsSync(logDir)) return { entries, since, until: now, logDir }

  let files = []
  try {
    files = readdirSync(logDir).filter((file) => /^\d{4}-\d{2}\.jsonl$/.test(file)).sort()
  } catch {
    return { entries, since, until: now, logDir }
  }
  for (const file of files) {
    let content = ''
    try {
      content = readFileSync(path.join(logDir, file), 'utf8')
    } catch {
      continue
    }
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        const ts = Date.parse(entry.ts)
        if (!Number.isFinite(ts)) continue
        if (ts >= since.getTime() && ts <= now.getTime()) entries.push(entry)
      } catch {
        // 忽略损坏行；不因单行失败中断回顾
      }
    }
  }
  entries.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  return { entries, since, until: now, logDir }
}

export function summarizeAudit(entries) {
  const stats = {
    total: entries.length,
    read: 0,
    write: 0,
    gate: { allow: 0, ask: 0, deny: 0, cancel: 0 },
    result: { ok: 0, denied: 0, cancelled: 0, error: 0 },
    tools: new Map(),
    targets: new Map(),
    durationSum: 0,
    durationCount: 0,
  }
  for (const entry of entries) {
    if (entry.kind === 'read') stats.read += 1
    else if (entry.kind === 'write') stats.write += 1
    const gate = entry.gate || 'unknown'
    if (gate in stats.gate) stats.gate[gate] += 1
    const result = entry.result || 'error'
    if (result in stats.result) stats.result[result] += 1
    if (entry.tool) stats.tools.set(entry.tool, (stats.tools.get(entry.tool) || 0) + 1)
    if (entry.target) stats.targets.set(entry.target, (stats.targets.get(entry.target) || 0) + 1)
    if (Number.isFinite(entry.durationMs)) {
      stats.durationSum += entry.durationMs
      stats.durationCount += 1
    }
  }
  const top = (map, limit = 5) => [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit)
  return {
    ...stats,
    avgDurationMs: stats.durationCount > 0 ? Math.round(stats.durationSum / stats.durationCount) : 0,
    topTools: top(stats.tools),
    topTargets: top(stats.targets, 3),
  }
}

export function formatAuditSummary(stats) {
  const tools = stats.topTools.length > 0
    ? stats.topTools.map(([name, count]) => `${name.replace(/^mcp__[^_]+__/, '')}×${count}`).join('、')
    : '无'
  const targets = stats.topTargets.length > 0
    ? stats.topTargets.map(([name, count]) => `${name}×${count}`).join('、')
    : '无'
  return [
    `- 审计：共 ${stats.total} 次；只读 ${stats.read}，写入 ${stats.write}；门禁 allow ${stats.gate.allow} / ask ${stats.gate.ask} / deny ${stats.gate.deny}；结果 ok ${stats.result.ok} / denied ${stats.result.denied} / cancelled ${stats.result.cancelled} / error ${stats.result.error}`,
    `- 高频工具：${tools}`,
    `- 写入目标：${targets}`,
    `- 平均耗时：${stats.avgDurationMs} ms`,
  ].join('\n')
}

export async function findHunyiDrawer(client, key) {
  let offset = 0
  for (let page = 0; page < 50; page += 1) {
    const result = await client.callTool('mempalace_list_drawers', { wing: 'wing_hunyi', limit: 100, offset })
    const payload = parseToolJson(result, 'mempalace_list_drawers')
    const drawers = Array.isArray(payload.drawers) ? payload.drawers : []
    for (const drawer of drawers) {
      if (resolveDrawerKey(drawer) === key) return drawer.drawer_id
    }
    offset += drawers.length
    if (drawers.length === 0 || (Number.isFinite(payload.total) && offset >= payload.total)) break
  }
  throw new ReviewError(`MemPalace 缺少 ${key}；请先运行 hunyi init`)
}

export async function readDrawerContent(client, drawerId) {
  const payload = parseToolJson(await client.callTool('mempalace_get_drawer', { drawer_id: drawerId }), 'mempalace_get_drawer')
  const content = typeof payload.content === 'string' ? payload.content : ''
  if (!content.trim()) throw new ReviewError(`抽屉内容为空：${drawerId}`)
  return content
}

export function writeLocalBackup(dshHome, key, content, now, subdir) {
  const dir = path.join(hunyiStateDir(dshHome), 'backups', subdir)
  mkdirSync(dir, { recursive: true })
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const file = path.join(dir, `${key.replace(/[^A-Za-z0-9_-]+/g, '_')}.${stamp}.md`)
  writeFileSync(file, content, 'utf8')
  return file
}

export function summarizeProjects(content) {
  const { lines, start, end } = findSection(content, '项目')
  const entries = []
  let current = null
  for (const line of lines.slice(start + 1, end)) {
    const heading = /^###\s+(.+?)\s*$/.exec(line.trim())
    if (heading) {
      if (current) entries.push(current)
      current = { name: heading[1], status: '未知' }
    } else if (current) {
      const status = /^-\s*状态：\s*(.+?)\s*$/.exec(line.trim())
      if (status) current.status = status[1]
    }
  }
  if (current) entries.push(current)
  const counts = { 进行中: 0, 完成: 0, 归档: 0, 其他: 0 }
  for (const entry of entries) {
    if (entry.status in counts) counts[entry.status] += 1
    else counts['其他'] += 1
  }
  return { total: entries.length, counts, entries }
}

function findSection(content, heading) {
  const lines = String(content).split('\n')
  const start = lines.findIndex((line) => new RegExp(`^##\\s+${heading}\\s*$`).test(line.trim()))
  if (start < 0) throw new ReviewError(`抽屉内容缺少章节：## ${heading}`)
  let end = lines.findIndex((line, index) => index > start && /^##\s+/.test(line.trim()))
  if (end < 0) end = lines.length
  return { lines, start, end }
}

/**
 * 在 ## 记录 下新增/替换一个受管条目，保留其它条目；去掉占位符。
 */
export function planRecordMerge(content, options) {
  const { sectionHeading = '记录', placeholder, entryHeading, entryText } = options
  const { lines, start, end } = findSection(content, sectionHeading)
  const body = lines.slice(start + 1, end)
  const entries = []
  let current = null
  for (const line of body) {
    const heading = /^###\s+(.+?)\s*$/.exec(line.trim())
    if (heading) {
      if (current) entries.push(current)
      current = { name: heading[1], lines: [line] }
    } else if (current) {
      current.lines.push(line)
    }
  }
  if (current) entries.push(current)
  const normalized = entries.map((entry) => ({
    name: entry.name,
    text: entry.lines.join('\n').replace(/\n+$/, ''),
  }))
  const existingIndex = normalized.findIndex((entry) => entry.name === entryHeading)
  let action = 'add'
  if (existingIndex >= 0) {
    if (normalized[existingIndex].text.replace(/\s+/g, ' ').trim() === entryText.replace(/\s+/g, ' ').trim()) {
      action = 'unchanged'
    } else {
      normalized[existingIndex] = { name: entryHeading, text: entryText }
      action = 'update'
    }
  } else {
    normalized.push({ name: entryHeading, text: entryText })
  }
  const sections = normalized.map((entry) => entry.text)
  if (sections.length === 0) sections.push(placeholder)
  const nextBody = ['', ...sections.flatMap((text) => [text, ''])]
  const nextLines = [...lines.slice(0, start + 1), ...nextBody, ...lines.slice(end)]
  const nextContent = `${nextLines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '')}\n`
  return {
    content: action === 'unchanged' ? String(content) : nextContent,
    changed: action !== 'unchanged',
    action,
    entryHeading,
  }
}

export function makeAuditLogEntry({ since, until, stats, projects }) {
  const heading = `周回顾摘要 · ${formatLocalDate(since)} ~ ${formatLocalDate(until)}`
  const projectLine = `- 项目状态：进行中 ${projects.counts['进行中']} / 完成 ${projects.counts['完成']} / 归档 ${projects.counts['归档']}（共 ${projects.total} 个）`
  const text = [
    `### ${heading}`,
    `- 时间范围：${formatLocalDate(since)} ~ ${formatLocalDate(until)}`,
    formatAuditSummary(stats),
    projectLine,
    '- 来源：本地审计 JSONL（hunyi review 自动汇总，仅元数据）',
  ].join('\n')
  return { heading, text }
}

export function makeReviewEntry({ until, conclusion, stats, projects, days }) {
  const date = formatLocalDate(until)
  const heading = `周回顾 · ${date}`
  const text = [
    `### ${heading}`,
    `- 时间范围：最近 ${days} 天（截至 ${date}）`,
    `- 结论：${conclusion}`,
    `- 依据：本地审计 ${stats.total} 次（写入 ${stats.write}、ask ${stats.gate.ask}、deny ${stats.gate.deny}）；项目 ${projects.total} 个（进行中 ${projects.counts['进行中']} / 完成 ${projects.counts['完成']}）`,
    '- 来源：hunyi review',
  ].join('\n')
  return { heading, text }
}

export async function runReview(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const now = options.now || new Date()
  const days = options.days ?? 7
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new ReviewError('--days 必须是 1–365 的整数')
  }
  const dryRun = Boolean(options.dryRun)
  const yes = Boolean(options.yes)
  const conclusion = typeof options.conclusion === 'string' ? options.conclusion.trim() : ''

  let externalAudit = null
  if (options.importExternal !== false) {
    try {
      externalAudit = await importExternalAudit({
        env,
        dshHome,
        now,
        days,
        ...(options.auditImportOptions || {}),
      })
    } catch {
      externalAudit = null
    }
  }
  const { entries, since, until } = collectAuditEntries({ dshHome, now, days })
  const stats = summarizeAudit(entries)
  const hub = hubUrls(env, options.hubUrl)
  const health = await checkHubHealth({ healthUrl: hub.healthUrl, timeoutMs: 2000, fetchImpl })
  if (!health.ok) throw new ReviewError(`MemPalace hub 不可用（${hub.healthUrl}）：${health.error}`)
  const client = createHubClient({ mcpUrl: hub.mcpUrl, healthUrl: hub.healthUrl, timeoutMs: 60000, fetchImpl })

  const projectsId = await findHunyiDrawer(client, 'hunyi/projects')
  const projectsContent = await readDrawerContent(client, projectsId)
  const projects = summarizeProjects(projectsContent)
  const logEntry = makeAuditLogEntry({ since, until, stats, projects })
  const logId = await findHunyiDrawer(client, 'hunyi/log')
  const logContent = await readDrawerContent(client, logId)
  const logPlan = planRecordMerge(logContent, {
    placeholder: '（暂无经确认的运行日志摘要）',
    entryHeading: logEntry.heading,
    entryText: logEntry.text,
  })

  let reviewPlan = null
  let reviewId = null
  let reviewCurrent = null
  if (conclusion) {
    const reviewEntry = makeReviewEntry({ until, conclusion, stats, projects, days })
    reviewId = await findHunyiDrawer(client, 'hunyi/review')
    reviewCurrent = await readDrawerContent(client, reviewId)
    reviewPlan = planRecordMerge(reviewCurrent, {
      placeholder: '（暂无周回顾记录）',
      entryHeading: reviewEntry.heading,
      entryText: reviewEntry.text,
    })
  }

  stdout.write(`浑仪周回顾（最近 ${days} 天：${formatLocalDate(since)} ~ ${formatLocalDate(until)}）\n`)
  if (externalAudit && externalAudit.total > 0) {
    stdout.write(`外部会话审计：opencode +${externalAudit.imported.opencode}，siyuan +${externalAudit.imported.siyuan}（仅元数据）\n`)
  }
  stdout.write(`审计来源：本地 JSONL，${entries.length} 条记录\n`)
  stdout.write(`${formatAuditSummary(stats)}\n`)
  stdout.write(`项目状态：进行中 ${projects.counts['进行中']} / 完成 ${projects.counts['完成']} / 归档 ${projects.counts['归档']}（共 ${projects.total}）\n`)
  stdout.write(`hunyi/log：${logPlan.action}（${logEntry.heading}）\n`)
  if (reviewPlan) stdout.write(`hunyi/review：${reviewPlan.action}（${formatLocalDate(until)} 结论）\n`)
  else stdout.write('hunyi/review：未提供 --conclusion，本次只写日志摘要（结论由你或 agent 决定后单独写入）\n')

  const changed = logPlan.changed || Boolean(reviewPlan?.changed)
  if (!changed) {
    stdout.write('回顾摘要与 review 记录已是最新，无需写入。\n')
    return { ok: true, code: 0, changed: false, stats, projects, logAction: logPlan.action }
  }
  if (dryRun) {
    stdout.write('\n[dry-run] 未写入任何数据。\n')
    return { ok: true, code: 0, dryRun: true, changed: false, stats, projects }
  }
  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || process.stdout,
    }))
    const accepted = await confirm('\n确认写入以上周回顾摘要到 MemPalace？[y/N] ')
    if (!accepted) {
      stdout.write('未确认，已取消；没有写入任何数据。\n')
      return { ok: false, code: 1, cancelled: true, changed: false, stats, projects }
    }
  }

  const backups = []
  const written = []
  for (const item of [
    { key: 'hunyi/log', id: logId, current: logContent, plan: logPlan },
    ...(reviewPlan ? [{ key: 'hunyi/review', id: reviewId, current: reviewCurrent, plan: reviewPlan }] : []),
  ]) {
    if (!item.plan.changed) continue
    backups.push(writeLocalBackup(dshHome, item.key, item.current, now, 'review'))
    const result = await client.callTool('mempalace_update_drawer', {
      drawer_id: item.id,
      content: item.plan.content,
    })
    const payload = parseToolJson(result, 'mempalace_update_drawer')
    if (payload.success === false) throw new ReviewError(`${item.key} 写入失败：${payload.error || '未知错误'}`)
    const readback = await readDrawerContent(client, item.id)
    if (readback.trim() !== item.plan.content.trim()) throw new ReviewError(`${item.key} 写入后读回校验失败`)
    written.push({ key: item.key, drawerId: item.id, action: item.plan.action })
    stdout.write(`已写入并读回校验：${item.key}（${item.plan.action}）\n`)
  }
  const receipt = writeReceipt(dshHome, 'review', { kind: 'review', days, written, backups }, { now })
  for (const backup of backups) stdout.write(`备份：${backup}\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  return { ok: true, code: 0, changed: true, stats, projects, written, backups, receipt }
}
