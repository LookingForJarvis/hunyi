/**
 * hunyi review：从本地 dsh 审计 JSONL 汇总元数据，生成候选周回顾摘要，
 * 预览 + 确认后写入 hunyi/log；可选 --conclusion 同步写入 hunyi/review。
 * 只读审计元数据，不读取/输出对话正文；写入后读回校验。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { sanitizeAuditEntry } from './audit.js'
import { appendAuditEntries, importExternalAudit } from './audit-import.js'
import { confirmAction } from './confirm.js'
import { uniqueBackupPath, writePrivateFile } from './fs-util.js'
import { evaluateProjects } from './projects-health.js'
import { checkHubHealth, createHubClient } from './hub.js'
import { parseToolJson, writeReceipt } from './init.js'
import { hunyiStateDir, hubUrls, resolveAuditDirForCli, resolveDshHome } from './paths.js'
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
  const logDir = resolveAuditDirForCli({
    env: options.env,
    dshHome,
    explicit: options.auditDir,
    configured: options.auditDirConfig,
    profile: options.profile,
  })
  const since = new Date(now.getTime() - days * 86400000)
  const entries = []
  if (!existsSync(logDir)) return { entries, since, until: now, logDir }

  let files = []
  try {
    files = readdirSync(logDir).filter((file) => /^\d{4}-\d{2}\.jsonl$/.test(file)).sort()
  } catch {
    return { entries, since, until: now, logDir }
  }
  let skipped = 0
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
        const entry = sanitizeAuditEntry(JSON.parse(line))
        if (!entry) {
          skipped += 1
          continue
        }
        const ts = Date.parse(entry.ts)
        if (!Number.isFinite(ts)) {
          skipped += 1
          continue
        }
        if (ts >= since.getTime() && ts <= now.getTime()) entries.push(entry)
      } catch {
        skipped += 1
        // 忽略损坏行；不因单行失败中断回顾
      }
    }
  }
  entries.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  return { entries, since, until: now, logDir, skipped }
}

/** 合并本地审计与待导入的外部审计：保留所有本地记录，仅按非空 entryId 去重后追加 fresh。 */
export function mergeAuditEntries(baseEntries, freshEntries) {
  const seen = new Set()
  const merged = []
  for (const entry of Array.isArray(baseEntries) ? baseEntries : []) {
    if (!entry) continue
    if (typeof entry.entryId === 'string' && entry.entryId) {
      if (seen.has(entry.entryId)) continue
      seen.add(entry.entryId)
    }
    merged.push(entry)
  }
  for (const entry of Array.isArray(freshEntries) ? freshEntries : []) {
    if (!entry) continue
    if (typeof entry.entryId === 'string' && entry.entryId) {
      if (seen.has(entry.entryId)) continue
      seen.add(entry.entryId)
    }
    merged.push(entry)
  }
  return merged.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
}

export function summarizeAudit(entries) {
  const stats = {
    total: entries.length,
    read: 0,
    write: 0,
    gate: { allow: 0, ask: 0, deny: 0, cancel: 0 },
    result: { ok: 0, denied: 0, cancelled: 0, error: 0, incomplete: 0 },
    tools: new Map(),
    targets: new Map(),
    durationSum: 0,
    durationCount: 0,
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.kind === 'read') stats.read += 1
    else if (entry.kind === 'write') stats.write += 1
    const gate = typeof entry.gate === 'string' ? entry.gate : 'unknown'
    if (Object.prototype.hasOwnProperty.call(stats.gate, gate)) stats.gate[gate] += 1
    const result = entry.incomplete === true
      ? 'incomplete'
      : (typeof entry.result === 'string' ? entry.result : 'error')
    if (Object.prototype.hasOwnProperty.call(stats.result, result)) stats.result[result] += 1
    if (typeof entry.tool === 'string' && entry.tool) stats.tools.set(entry.tool, (stats.tools.get(entry.tool) || 0) + 1)
    if (typeof entry.target === 'string' && entry.target) stats.targets.set(entry.target, (stats.targets.get(entry.target) || 0) + 1)
    if (Number.isFinite(entry.durationMs) && entry.durationMs >= 0) {
      stats.durationSum += entry.durationMs
      stats.durationCount += 1
    }
  }
  const top = (map, limit = 5) => [...map.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, limit)
  return {
    ...stats,
    avgDurationMs: stats.durationCount > 0 ? Math.round(stats.durationSum / stats.durationCount) : 0,
    topTools: top(stats.tools),
    topTargets: top(stats.targets, 3),
  }
}

export function formatAuditSummary(stats) {
  const tools = stats.topTools.length > 0
    ? stats.topTools.map(([name, count]) => `${String(name).replace(/^mcp__[^_]+__/, '')}×${count}`).join('、')
    : '无'
  const targets = stats.topTargets.length > 0
    ? stats.topTargets.map(([name, count]) => `${String(name)}×${count}`).join('、')
    : '无'
  return [
    `- 审计：共 ${stats.total} 次；只读 ${stats.read}，写入 ${stats.write}；门禁 allow ${stats.gate.allow} / ask ${stats.gate.ask} / deny ${stats.gate.deny}；结果 ok ${stats.result.ok} / denied ${stats.result.denied} / cancelled ${stats.result.cancelled} / error ${stats.result.error} / incomplete ${stats.result.incomplete}`,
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
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const base = `${key.replace(/[^A-Za-z0-9_-]+/g, '_')}.${stamp}`
  const file = uniqueBackupPath(dir, base, '.md')
  return writePrivateFile(file, content)
}

export function summarizeProjects(content) {
  const { lines, start, end } = findSection(content, '项目')
  const entries = []
  let current = null
  for (const line of lines.slice(start + 1, end)) {
    const heading = /^###\s+(.+?)\s*$/.exec(line.trim())
    if (heading) {
      if (current) entries.push(current)
      current = { name: heading[1], status: '未知', fields: {} }
    } else if (current) {
      const match = /^-\s*([^：:]+?)[：:]\s*(.*)$/.exec(line.trim())
      if (match) current.fields[match[1].trim()] = match[2].trim()
    }
  }
  if (current) entries.push(current)
  for (const entry of entries) {
    entry.status = entry.fields['状态'] || '未知'
  }
  const counts = { 进行中: 0, 完成: 0, 归档: 0, 其他: 0 }
  for (const entry of entries) {
    if (entry.status in counts) counts[entry.status] += 1
    else counts['其他'] += 1
  }
  return { total: entries.length, counts, entries }
}

export function healthFromProjects(projects, now = new Date(), options = {}) {
  const entries = (projects.entries || []).map((entry) => ({
    name: entry.name,
    fields: entry.fields || { 状态: entry.status },
  }))
  return evaluateProjects(entries, { now, activeLimit: options.activeLimit, staleDays: options.staleDays })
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
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n+$/, '\n')
  const head = lines.slice(0, start + 1).join('\n')
  const tail = lines.slice(end).join('\n')
  const nextContent = `${head}\n${nextBody}${tail ? `\n${tail}` : ''}`.replace(/\n+$/, '') + '\n'
  return {
    content: action === 'unchanged' ? String(content) : nextContent,
    changed: action !== 'unchanged',
    action,
    entryHeading,
  }
}

function countUncalibratedPrinciples(content) {
  return (String(content).match(/^-\s*偏离信号：\s*待人工校准/mg) || []).length
}

function countPendingToolOps(content) {
  return (String(content).match(/^-\s*(?:初始化|自检|恢复)：\s*(?:待补|待评估)/gm) || []).length
}

export function makeAuditLogEntry({ since, until, stats, projects, health = null, pending = null, pendingError = null }) {
  const heading = `周回顾摘要 · ${formatLocalDate(since)} ~ ${formatLocalDate(until)}`
  const projectLine = `- 项目状态：进行中 ${projects.counts['进行中']} / 完成 ${projects.counts['完成']} / 归档 ${projects.counts['归档']}（共 ${projects.total} 个）`
  const healthLine = health
    ? `- 项目健康：进行中 ${health.activeCount} 个（建议 ≤${health.activeLimit}）；下一步待补 ${health.metrics.missingNext} 个；卡点 ${health.metrics.withBlocker} 个；超过 ${health.staleDays} 天未更新 ${health.metrics.stale} 个`
    : null
  const pendingLine = pendingError
    ? `- 待归位：读取失败（${pendingError}），本次未统计`
    : pending
      ? `- 待归位：原则待校准 ${pending.uncalibratedPrinciples} 条；工具运维待补 ${pending.pendingToolOps} 项`
      : null
  const text = [
    `### ${heading}`,
    `- 时间范围：${formatLocalDate(since)} ~ ${formatLocalDate(until)}`,
    formatAuditSummary(stats),
    projectLine,
    ...(healthLine ? [healthLine] : []),
    ...(pendingLine ? [pendingLine] : []),
    '- 来源：本地审计 JSONL（hunyi review 自动汇总，仅元数据）',
  ].join('\n')
  return { heading, text }
}

export function makeReviewEntry({ until, conclusion, stats, projects, health = null, days }) {
  const date = formatLocalDate(until)
  const heading = `周回顾 · ${date}`
  const healthNote = health && health.issues.length > 0
    ? `；项目健康关注 ${health.issues.length + (health.metrics.missingNext || 0)} 项`
    : ''
  const text = [
    `### ${heading}`,
    `- 时间范围：最近 ${days} 天（截至 ${date}）`,
    `- 结论：${conclusion}`,
    `- 依据：本地审计 ${stats.total} 次（写入 ${stats.write}、ask ${stats.gate.ask}、deny ${stats.gate.deny}）；项目 ${projects.total} 个（进行中 ${projects.counts['进行中']} / 完成 ${projects.counts['完成']}）${healthNote}`,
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

  const hub = hubUrls(env, options.hubUrl)
  const health = await checkHubHealth({ healthUrl: hub.healthUrl, timeoutMs: 2000, fetchImpl, env })
  if (!health.ok) throw new ReviewError(`MemPalace hub 不可用（${hub.healthUrl}）：${health.error}`)

  let externalAudit = null
  let externalAuditError = null
  let importedFreshEntries = []
  if (options.importExternal !== false) {
    try {
      externalAudit = await importExternalAudit({
        env,
        dshHome,
        now,
        days,
        ...(options.auditImportOptions || {}),
        auditDir: options.auditDir,
        ...(options.auditDirConfig !== undefined ? { auditDirConfig: options.auditDirConfig } : {}),
        ...(options.profile ? { profile: options.profile } : {}),
        // 先只读预览；确认写入后再把 fresh 条目追加到本地审计，取消/失败不落盘。
        write: false,
      })
      importedFreshEntries = Array.isArray(externalAudit.entries) ? externalAudit.entries : []
    } catch (error) {
      externalAudit = null
      externalAuditError = error?.message || String(error)
    }
  }
  const collected = collectAuditEntries({
    dshHome, env, now, days,
    auditDir: options.auditDir,
    ...(options.auditDirConfig !== undefined ? { auditDirConfig: options.auditDirConfig } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
  })
  let entries = collected.entries
  const { since, until } = collected
  if (importedFreshEntries.length > 0) {
    entries = mergeAuditEntries(entries, importedFreshEntries)
  }
  const flushExternalAudit = async () => {
    if (!externalAudit || importedFreshEntries.length === 0) return
    try {
      const appended = appendAuditEntries(dshHome, importedFreshEntries, {
        env,
        now,
        profile: options.profile,
        auditDir: options.auditDir,
        auditDirConfig: options.auditDirConfig,
        logDir: collected.logDir,
      })
      externalAudit = {
        ...externalAudit,
        file: appended.file,
        files: appended.files,
        written: true,
      }
    } catch (error) {
      externalAuditError = error?.message || String(error)
    }
  }
  const stats = summarizeAudit(entries)
  const client = createHubClient({ mcpUrl: hub.mcpUrl, healthUrl: hub.healthUrl, timeoutMs: 60000, fetchImpl, env })

  const projectsId = await findHunyiDrawer(client, 'hunyi/projects')
  const projectsContent = await readDrawerContent(client, projectsId)
  const projects = summarizeProjects(projectsContent)
  const projectHealth = healthFromProjects(projects, now, options.projectHealthOptions || {})
  let pending = { uncalibratedPrinciples: 0, pendingToolOps: 0 }
  let pendingError = null
  try {
    const principlesContent = await readDrawerContent(client, await findHunyiDrawer(client, 'hunyi/principles'))
    const toolsContent = await readDrawerContent(client, await findHunyiDrawer(client, 'hunyi/tools'))
    pending = {
      uncalibratedPrinciples: countUncalibratedPrinciples(principlesContent),
      pendingToolOps: countPendingToolOps(toolsContent),
    }
  } catch (error) {
    // 待归位统计失败不阻断回顾，但必须显式标记盲区，不能伪装为 0。
    pendingError = error?.message || String(error)
  }
  const logEntry = makeAuditLogEntry({ since, until, stats, projects, health: projectHealth, pending, pendingError })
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
    const reviewEntry = makeReviewEntry({ until, conclusion, stats, projects, health: projectHealth, days })
    reviewId = await findHunyiDrawer(client, 'hunyi/review')
    reviewCurrent = await readDrawerContent(client, reviewId)
    reviewPlan = planRecordMerge(reviewCurrent, {
      placeholder: '（暂无周回顾记录）',
      entryHeading: reviewEntry.heading,
      entryText: reviewEntry.text,
    })
  }

  stdout.write(`浑仪周回顾（最近 ${days} 天：${formatLocalDate(since)} ~ ${formatLocalDate(until)}）\n`)
  if (externalAuditError) {
    stdout.write(`警告：外部会话审计导入失败，已跳过：${externalAuditError}\n`)
  } else if (externalAudit && externalAudit.total > 0) {
    stdout.write(`${dryRun ? '外部会话审计（预览，未写入）：' : '外部会话审计：'}opencode +${externalAudit.imported.opencode}，siyuan +${externalAudit.imported.siyuan}（仅元数据）\n`)
  }
  if (externalAudit?.warnings?.length) {
    for (const warning of externalAudit.warnings) stdout.write(`警告：${warning}\n`)
  }
  stdout.write(`审计来源：本地 JSONL，${entries.length} 条记录\n`)
  stdout.write(`${formatAuditSummary(stats)}\n`)
  stdout.write(`项目状态：进行中 ${projects.counts['进行中']} / 完成 ${projects.counts['完成']} / 归档 ${projects.counts['归档']}（共 ${projects.total}）\n`)
  stdout.write(`项目健康：进行中 ${projectHealth.activeCount} 个（建议 ≤${projectHealth.activeLimit}）；下一步待补 ${projectHealth.metrics.missingNext} 个；卡点 ${projectHealth.metrics.withBlocker} 个；超过 ${projectHealth.staleDays} 天未更新 ${projectHealth.metrics.stale} 个\n`)
  for (const issue of projectHealth.issues) stdout.write(`  [警告] ${issue.message}\n`)
  if (projectHealth.suggestions.length > 0) {
    stdout.write(`聚焦建议：${projectHealth.suggestions.slice(0, 3).join('；')}\n`)
  }
  if (pendingError) {
    stdout.write(`待归位事项：读取失败（${pendingError}），本次未统计（盲区）\n`)
  } else {
    stdout.write(`待归位事项：原则待校准 ${pending.uncalibratedPrinciples} 条；工具运维待补 ${pending.pendingToolOps} 项\n`)
  }
  stdout.write(`周回顾结论草稿（需你确认后用 --conclusion 写入）：${projectHealth.suggestions[0] || '保持当前项目组合，按计划推进'}\n`)
  stdout.write(`hunyi/log：${logPlan.action}（${logEntry.heading}）\n`)
  if (reviewPlan) stdout.write(`hunyi/review：${reviewPlan.action}（${formatLocalDate(until)} 结论）\n`)
  else stdout.write('hunyi/review：未提供 --conclusion，本次只写日志摘要（结论由你或 agent 决定后单独写入）\n')

  const changed = logPlan.changed || Boolean(reviewPlan?.changed)
  if (!changed) {
    if (!dryRun && yes) {
      await flushExternalAudit()
    } else if (!dryRun && importedFreshEntries.length > 0) {
      stdout.write(`提示：有 ${importedFreshEntries.length} 条外部会话审计待导入；本次未写入（传 --yes 或运行 hunyi audit import 导入）。\n`)
    }
    stdout.write('回顾摘要与 review 记录已是最新，无需写入。\n')
    if (externalAuditError) stdout.write(`警告：外部审计导入失败：${externalAuditError}\n`)
    return {
      ok: true, code: 0, changed: false, stats, projects, projectHealth, pending,
      ...(pendingError ? { pendingError } : {}),
      ...(externalAuditError ? { externalAuditError } : {}),
      logAction: logPlan.action,
    }
  }
  if (dryRun) {
    stdout.write('\n[dry-run] 未写入任何数据。\n')
    return {
      ok: true, code: 0, dryRun: true, changed: false, stats, projects, projectHealth, pending,
      ...(pendingError ? { pendingError } : {}),
    }
  }
  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || process.stdout,
    }))
    const accepted = await confirm('\n确认写入以上周回顾摘要到 MemPalace？[y/N] ')
    if (!accepted) {
      stdout.write('未确认，已取消；没有写入任何数据。\n')
      return {
        ok: false, code: 1, cancelled: true, changed: false, stats, projects, projectHealth, pending,
        ...(pendingError ? { pendingError } : {}),
      }
    }
  }

  const items = [
    { key: 'hunyi/log', id: logId, current: logContent, plan: logPlan },
    ...(reviewPlan ? [{ key: 'hunyi/review', id: reviewId, current: reviewCurrent, plan: reviewPlan }] : []),
  ].filter((item) => item.plan.changed)
  // 确认期间的 TOCTOU 检查：任一会写入的抽屉被并发修改则整体中止，不覆盖。
  for (const item of items) {
    const latest = await readDrawerContent(client, item.id)
    if (latest.trim() !== item.current.trim()) {
      throw new ReviewError(`${item.key} 在确认期间被其他进程修改，已中止写入；请重新运行 hunyi review`)
    }
  }
  const backups = []
  const written = []
  try {
    for (const item of items) {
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
  } catch (error) {
    const failedReceipt = writeReceipt(
      dshHome,
      'review-failed',
      {
        kind: 'review',
        status: 'failed',
        days,
        error: error?.message || String(error),
        written,
        backups,
      },
      { now },
    )
    const detail = written.length > 0 || backups.length > 0 || failedReceipt
      ? `；已写入 ${written.length} 项；备份：${backups.join('、') || '无'}；失败回执：${failedReceipt || '写入失败'}`
      : ''
    throw new ReviewError(`${error?.message || String(error)}${detail}`)
  }
  await flushExternalAudit()
  const receipt = writeReceipt(dshHome, 'review', {
    kind: 'review',
    days,
    written,
    backups,
    ...(pendingError ? { pendingError } : {}),
    externalAudit: externalAudit
      ? { imported: externalAudit.imported, skipped: externalAudit.skipped, total: externalAudit.total, file: externalAudit.file || null }
      : null,
    externalAuditError,
  }, { now })
  for (const backup of backups) stdout.write(`备份：${backup}\n`)
  if (externalAuditError) stdout.write(`警告：外部会话审计写入失败：${externalAuditError}\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  return {
    ok: true, code: 0, changed: true, stats, projects, projectHealth, pending,
    ...(pendingError ? { pendingError } : {}),
    ...(externalAuditError ? { externalAuditError } : {}),
    written, backups, receipt,
  }
}
