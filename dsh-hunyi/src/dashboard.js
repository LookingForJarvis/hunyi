/**
 * hunyi dashboard：从 MemPalace 读取 hunyi/* 只读生成静态 HTML 看板。
 * 支持两段式：
 * 1. 直接渲染（程序读取 MemPalace + 渲染 HTML）；
 * 2. 大模型总结模式：`--snapshot <file>` 输出结构化状态 → agent 生成总结 JSON →
 *    `--summary <file>` 渲染，并显示“看板加载时间 = 大模型总结时间 + 程序执行时间”。
 * 不修改 MemPalace；输出默认 $DSH_HOME/hunyi/state/dashboard.html。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { atomicWriteFile } from './fs-util.js'
import { checkHubHealth, createHubClient } from './hub.js'
import { hunyiStateDir, hubUrls, resolveDshHome } from './paths.js'
import { findHunyiDrawer, readDrawerContent } from './review.js'

export class DashboardError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'DashboardError'
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function sectionLines(content, heading) {
  const lines = String(content).split('\n')
  const start = lines.findIndex((line) => new RegExp(`^##\\s+${heading}\\s*$`).test(line.trim()))
  if (start < 0) return []
  let end = lines.findIndex((line, index) => index > start && /^##\s+/.test(line.trim()))
  if (end < 0) end = lines.length
  return lines.slice(start + 1, end)
}

export function parseEntries(content, heading) {
  const groups = []
  let current = null
  for (const line of sectionLines(content, heading)) {
    const headingMatch = /^###\s+(.+?)\s*$/.exec(line.trim())
    if (headingMatch) {
      if (current) groups.push(current)
      current = { name: headingMatch[1], fields: {} }
    } else if (current) {
      const match = /^-\s*([^：:]+?)[：:]\s*(.*)$/.exec(line.trim())
      if (match) current.fields[match[1].trim()] = match[2].trim()
    }
  }
  if (current) groups.push(current)
  return groups.filter((group) => !/^（暂无|^（尚未/.test(group.name))
}

function headingList(content, heading, limit = 5) {
  return sectionLines(content, heading)
    .map((line) => /^###\s+(.+?)\s*$/.exec(line.trim())?.[1])
    .filter(Boolean)
    .slice(-limit)
    .reverse()
}

function renderList(items, render) {
  if (items.length === 0) return '<p class="empty">暂无记录</p>'
  return `<ul>${items.map((item) => `<li>${render(item)}</li>`).join('')}</ul>`
}

function normalizeStringList(value, label) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new DashboardError(`看板总结的 ${label} 必须是字符串数组`)
  }
  return value.map((item) => item.trim()).filter(Boolean)
}

export function normalizeSummary(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DashboardError('看板总结必须是 JSON 对象')
  }
  const summaryDurationMs = Number(input.summaryDurationMs ?? input.summaryMs ?? 0)
  if (!Number.isFinite(summaryDurationMs) || summaryDurationMs < 0) {
    throw new DashboardError('看板总结的 summaryDurationMs 必须是非负数字')
  }
  if (summaryDurationMs > 3600000) {
    throw new DashboardError('看板总结的 summaryDurationMs 超过 1 小时上限，可能单位错误')
  }
  if (input.generatedAt !== undefined && typeof input.generatedAt === 'string' && input.generatedAt.length > 80) {
    throw new DashboardError('看板总结的 generatedAt 过长')
  }
  if (input.summary !== undefined && typeof input.summary !== 'string') {
    throw new DashboardError('看板总结的 summary 必须是字符串')
  }
  return {
    summaryDurationMs: Math.round(summaryDurationMs),
    summary: typeof input.summary === 'string' ? input.summary.trim() : '',
    highlights: normalizeStringList(input.highlights, 'highlights'),
    focus: normalizeStringList(input.focus, 'focus'),
    risks: normalizeStringList(input.risks, 'risks'),
    model: typeof input.model === 'string' ? input.model.trim() : '',
    generatedAt: typeof input.generatedAt === 'string' ? input.generatedAt.trim() : '',
  }
}

export function loadSummaryFile(file) {
  const resolved = path.resolve(file)
  if (!existsSync(resolved)) throw new DashboardError(`看板总结文件不存在：${resolved}`)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(resolved, 'utf8'))
  } catch (error) {
    throw new DashboardError(`看板总结不是有效 JSON：${error?.message || String(error)}`)
  }
  return normalizeSummary(parsed)
}

export function defaultSummaryPath(dshHome) {
  return path.join(hunyiStateDir(dshHome), 'dashboard-summary.json')
}

export const SUMMARY_STALE_MS = 7 * 24 * 60 * 60 * 1000

/** 判断大模型总结是否过期（默认超过 7 天）；generatedAt 缺失/不可解析时不判过期但标记。 */
export function summaryStaleness(summary, now = new Date()) {
  if (!summary) return { staleDays: 0, missingGeneratedAt: false, invalidGeneratedAt: false }
  const raw = summary.generatedAt
  if (!raw) return { staleDays: 0, missingGeneratedAt: true, invalidGeneratedAt: false }
  const created = Date.parse(raw)
  if (!Number.isFinite(created)) return { staleDays: 0, missingGeneratedAt: false, invalidGeneratedAt: true }
  const end = now instanceof Date ? now.getTime() : Date.parse(now)
  if (!Number.isFinite(end) || end <= created) return { staleDays: 0, missingGeneratedAt: false, invalidGeneratedAt: false }
  const age = end - created
  return {
    staleDays: age > SUMMARY_STALE_MS ? Math.floor(age / (24 * 60 * 60 * 1000)) : 0,
    missingGeneratedAt: false,
    invalidGeneratedAt: false,
  }
}

export function buildSnapshot(dashboard) {
  const projectCounts = { 进行中: 0, 完成: 0, 归档: 0, 其他: 0 }
  for (const project of dashboard.projects) {
    const status = project.fields['状态'] || '未知'
    if (status in projectCounts) projectCounts[status] += 1
    else projectCounts['其他'] += 1
  }
  return {
    generatedAt: dashboard.generatedAt,
    coreTitle: dashboard.coreTitle,
    counts: {
      tools: dashboard.tools.length,
      projects: dashboard.projects.length,
      projectStatus: projectCounts,
      principles: dashboard.principles.length,
      logs: dashboard.logs.length,
      reviews: dashboard.reviews.length,
    },
    projects: dashboard.projects.map((project) => ({
      name: project.name,
      status: project.fields['状态'] || '未知',
      next: project.fields['下一步'] || '',
      blocker: project.fields['卡点'] || '',
      updated: project.fields['最近更新'] || '',
    })),
    tools: dashboard.tools.map((tool) => ({
      name: tool.name,
      category: tool.fields['类别'] || '',
      status: tool.fields['状态'] || '',
      purpose: tool.fields['用途'] || '',
    })),
    principles: dashboard.principles.length,
    recentLogs: dashboard.logs,
    recentReviews: dashboard.reviews,
  }
}

export function renderDashboard(data) {
  const {
    generatedAt,
    durationMs,
    coreTitle,
    tools,
    projects,
    principles,
    logs,
    reviews,
    summary = null,
    totalDurationMs = durationMs,
  } = data
  const summaryMs = summary?.summaryDurationMs ?? 0
  const projectCounts = { 进行中: 0, 完成: 0, 归档: 0, 其他: 0 }
  for (const project of projects) {
    const status = project.fields['状态'] || '未知'
    if (status in projectCounts) projectCounts[status] += 1
    else projectCounts['其他'] += 1
  }
  const projectRows = projects.map((project) => {
    const fields = project.fields
    return `<tr>
      <td>${escapeHtml(project.name)}</td>
      <td><span class="badge status-${escapeHtml(fields['状态'] || '未知')}">${escapeHtml(fields['状态'] || '未知')}</span></td>
      <td>${escapeHtml(fields['下一步'] || '')}</td>
      <td>${escapeHtml(fields['卡点'] || '')}</td>
      <td>${escapeHtml(fields['最近更新'] || '')}</td>
    </tr>`
  }).join('')
  const summaryMeta = [summary?.model, summary?.generatedAt ? `总结生成于 ${summary.generatedAt}` : '']
    .filter(Boolean)
    .join(' · ')
  const staleness = summaryStaleness(summary, generatedAt)
  const staleNote = staleness.staleDays > 0
    ? `<p class="warning">总结已过期 ${staleness.staleDays} 天（生成于 ${escapeHtml(summary.generatedAt)}）；请重新生成状态快照与总结。</p>`
    : staleness.invalidGeneratedAt
      ? '<p class="warning">总结的 generatedAt 无法解析，无法判断是否过期。</p>'
      : !summary ? '' : staleness.missingGeneratedAt ? '<p class="warning">总结未标注 generatedAt，无法判断是否过期。</p>' : ''
  const summaryPanel = summary
    ? `<div class="panel summary">
  <h2>大模型状态总结${summaryMeta ? ` <span class="empty">· ${escapeHtml(summaryMeta)}</span>` : ''}</h2>
  ${staleNote}
  ${summary.summary ? `<p>${escapeHtml(summary.summary)}</p>` : '<p class="empty">未提供总结正文</p>'}
  ${summary.highlights.length > 0 ? `<h3>要点</h3>${renderList(summary.highlights, (item) => escapeHtml(item))}` : ''}
  ${summary.focus.length > 0 ? `<h3>建议聚焦</h3>${renderList(summary.focus, (item) => escapeHtml(item))}` : ''}
  ${summary.risks.length > 0 ? `<h3>风险 / 卡点</h3>${renderList(summary.risks, (item) => escapeHtml(item))}` : ''}
</div>`
    : ''
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>浑仪看板</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --text:#1f2328; --muted:#6b7280; --line:#e5e7eb; --accent:#2563eb; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1115; --card:#171a21; --text:#e6e8ec; --muted:#9aa3b2; --line:#2a2f3a; --accent:#60a5fa; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:24px; background:var(--bg); color:var(--text); font: 14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
  h1 { margin:0 0 4px; font-size:22px; } h2 { margin:0 0 12px; font-size:16px; } h3 { margin:12px 0 6px; font-size:13px; color:var(--muted); font-weight:600; }
  .meta { color:var(--muted); margin-bottom:18px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:16px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
  .value { font-size:26px; font-weight:650; } .label { color:var(--muted); font-size:12px; }
  .panel { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; margin-bottom:16px; }
  .summary p { margin:0 0 8px; } .two { display:grid; grid-template-columns:repeat(auto-fit,minmax(320px,1fr)); gap:16px; }
  table { width:100%; border-collapse:collapse; } th,td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top; } th { color:var(--muted); font-weight:500; }
  .badge { display:inline-block; padding:1px 8px; border-radius:999px; border:1px solid var(--line); font-size:12px; white-space:nowrap; }
  .status-进行中 { color:#2563eb; border-color:#93c5fd; } .status-完成 { color:#15803d; border-color:#86efac; } .status-归档 { color:#6b7280; }
  .empty { color:var(--muted); } .warning { color:#b45309; font-weight:600; } ul { margin:0; padding-left:20px; } a { color:var(--accent); }
  code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  .timing { font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<h1>浑仪看板</h1>
<div class="meta">${escapeHtml(coreTitle || 'hunyi/core')} · 生成时间 ${escapeHtml(generatedAt)} · <span class="timing">看板加载时间 ${totalDurationMs} ms（大模型总结 ${summary ? `${summaryMs} ms` : '未提供 0 ms'} + 程序执行 ${durationMs} ms）</span></div>
${summaryPanel}
<div class="grid">
  <div class="card"><div class="label">工具</div><div class="value">${tools.length}</div></div>
  <div class="card"><div class="label">项目</div><div class="value">${projects.length}</div><div class="label">进行中 ${projectCounts['进行中']} / 完成 ${projectCounts['完成']} / 归档 ${projectCounts['归档']}</div></div>
  <div class="card"><div class="label">原则</div><div class="value">${principles.length}</div></div>
  <div class="card"><div class="label">日志摘要</div><div class="value">${logs.length}</div></div>
  <div class="card"><div class="label">回顾/提案</div><div class="value">${reviews.length}</div></div>
</div>
<div class="panel">
  <h2>项目</h2>
  ${projects.length === 0 ? '<p class="empty">暂无项目</p>' : `<table><thead><tr><th>名称</th><th>状态</th><th>下一步</th><th>卡点</th><th>最近更新</th></tr></thead><tbody>${projectRows}</tbody></table>`}
</div>
<div class="two">
  <div class="panel">
    <h2>工具</h2>
    ${renderList(tools, (tool) => `<strong>${escapeHtml(tool.name)}</strong> <span class="badge">${escapeHtml(tool.fields['状态'] || '')}</span> <span class="empty">${escapeHtml(tool.fields['类别'] || '')}</span><br><span class="empty">${escapeHtml(tool.fields['用途'] || '')}</span>`)}
  </div>
  <div class="panel">
    <h2>原则（${principles.length}）</h2>
    ${renderList(principles.slice(0, 12), (item) => `<strong>${escapeHtml(item.name)}</strong><br><span class="empty">${escapeHtml((item.fields['原文'] || '').slice(0, 120))}</span>`)}
    ${principles.length > 12 ? `<p class="empty">仅显示前 12 条，共 ${principles.length} 条。</p>` : ''}
  </div>
</div>
<div class="two">
  <div class="panel">
    <h2>最近日志摘要</h2>
    ${renderList(logs, (title) => escapeHtml(title))}
  </div>
  <div class="panel">
    <h2>最近回顾 / 升级提案</h2>
    ${renderList(reviews, (title) => escapeHtml(title))}
  </div>
</div>
</body>
</html>
`
}

export async function runDashboard(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const now = options.now || new Date()
  const startedAt = Date.now()
  let summary = null
  let summaryWarning = null
  if (options.summaryFile) {
    summary = loadSummaryFile(options.summaryFile)
  } else if (options.useDefaultSummary !== false) {
    const fallback = defaultSummaryPath(dshHome)
    if (existsSync(fallback)) {
      try {
        summary = loadSummaryFile(fallback)
      } catch (error) {
        summaryWarning = `默认看板总结无法读取，已忽略：${error?.message || String(error)}`
      }
    }
  }
  const hub = hubUrls(env, options.hubUrl)
  const health = await checkHubHealth({ healthUrl: hub.healthUrl, timeoutMs: 2000, fetchImpl, env })
  if (!health.ok) throw new DashboardError(`MemPalace hub 不可用（${hub.healthUrl}）：${health.error}`)
  const client = createHubClient({ mcpUrl: hub.mcpUrl, healthUrl: hub.healthUrl, timeoutMs: 30000, fetchImpl, env })

  const data = {}
  for (const key of ['core', 'tools', 'projects', 'principles', 'log', 'review']) {
    const id = await findHunyiDrawer(client, `hunyi/${key}`)
    data[key] = await readDrawerContent(client, id)
  }
  const dashboard = {
    generatedAt: now.toISOString(),
    durationMs: Math.max(0, Date.now() - startedAt),
    coreTitle: (data.core.split('\n')[0] || 'hunyi/core').replace(/^#\s*/, ''),
    tools: parseEntries(data.tools, '工具'),
    projects: parseEntries(data.projects, '项目'),
    principles: parseEntries(data.principles, '条目'),
    logs: headingList(data.log, '记录'),
    reviews: headingList(data.review, '记录'),
    summary,
  }
  dashboard.totalDurationMs = dashboard.durationMs + (summary?.summaryDurationMs ?? 0)
  const staleness = summaryStaleness(summary, now)
  dashboard.summaryStaleDays = staleness.staleDays
  if (staleness.staleDays > 0) {
    const staleWarning = `看板总结已过期 ${staleness.staleDays} 天（生成于 ${summary.generatedAt}）；建议重新生成快照与总结`
    summaryWarning = summaryWarning ? `${summaryWarning}；${staleWarning}` : staleWarning
  } else if (summary && staleness.missingGeneratedAt) {
    const missingWarning = '看板总结缺少 generatedAt，无法判断是否过期'
    summaryWarning = summaryWarning ? `${summaryWarning}；${missingWarning}` : missingWarning
  } else if (summary && staleness.invalidGeneratedAt) {
    const invalidWarning = '看板总结的 generatedAt 无法解析，无法判断是否过期'
    summaryWarning = summaryWarning ? `${summaryWarning}；${invalidWarning}` : invalidWarning
  }

  const dryRun = Boolean(options.dryRun)
  let snapshotFile = null
  if (options.snapshot) {
    snapshotFile = path.resolve(options.snapshot)
    if (!dryRun) {
      atomicWriteFile(snapshotFile, `${JSON.stringify(buildSnapshot(dashboard), null, 2)}\n`, { mode: 0o644 })
    }
    stdout.write(`${dryRun ? '[dry-run] 将写入结构化状态快照' : '结构化状态快照'}：${snapshotFile}\n`)
  }

  const output = options.output
    ? path.resolve(options.output)
    : path.join(hunyiStateDir(dshHome), 'dashboard.html')
  if (!dryRun) {
    mkdirSync(path.dirname(output), { recursive: true })
    atomicWriteFile(output, renderDashboard(dashboard), { mode: 0o644 })
    stdout.write(`浑仪看板已生成：${output}\n`)
  } else {
    stdout.write(`[dry-run] 将生成看板：${output}（未写入任何文件）\n`)
  }
  if (summaryWarning) stdout.write(`警告：${summaryWarning}\n`)
  stdout.write(`工具 ${dashboard.tools.length} / 项目 ${dashboard.projects.length} / 原则 ${dashboard.principles.length} / 日志摘要 ${dashboard.logs.length} / 回顾与提案 ${dashboard.reviews.length}\n`)
  stdout.write(`看板加载时间：${dashboard.totalDurationMs} ms（大模型总结 ${summary ? `${summary.summaryDurationMs} ms` : '未提供 0 ms'} + 程序执行 ${dashboard.durationMs} ms）\n`)
  if (dryRun) stdout.write('\n[dry-run] 未写入看板或快照文件。\n')
  return {
    ok: true,
    code: 0,
    ...(dryRun ? { dryRun: true, changed: false } : {}),
    output,
    ...(snapshotFile ? { snapshotFile } : {}),
    ...dashboard,
    summaryStale: staleness,
    ...(summaryWarning ? { summaryWarning } : {}),
  }
}
