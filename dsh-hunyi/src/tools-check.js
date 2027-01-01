/**
 * hunyi tools check / list：只读检查 hunyi/tools 的完整性、镜像文档与工程位置，辅助 personal-toolbox 体检与对账。
 * 不执行工具自检命令、不修改 MemPalace 或思源。
 */
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseEntries } from './dashboard.js'
import { checkHubHealth, createHubClient } from './hub.js'
import { hubUrls } from './paths.js'
import { findHunyiDrawer, readDrawerContent } from './review.js'
import { SIYUAN_TOOL_CATEGORIES, SIYUAN_TOOLS_ROOT } from './siyuan-tools.js'

export class ToolsError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'ToolsError'
  }
}

const VALID_STATUS = new Set(['在用', '闲置', '已弃用', '待评估'])
const REQUIRED_FIELDS = ['名称', '类别', '用途', '调用方式', '状态']

function homeDir(env = process.env) {
  const value = env.HOME && String(env.HOME).trim()
  return value ? path.resolve(value) : os.homedir()
}

function expandHomePath(value, env) {
  const raw = String(value || '').trim().replace(/^['"]|['"]$/g, '')
  if (raw === '~' || raw === '$HOME' || raw === '${HOME}') return homeDir(env)
  if (raw.startsWith('~/')) return path.join(homeDir(env), raw.slice(2))
  if (raw.startsWith('$HOME/')) return path.join(homeDir(env), raw.slice('$HOME/'.length))
  if (raw.startsWith('${HOME}/')) return path.join(homeDir(env), raw.slice('${HOME}/'.length))
  return raw
}

function isPathLike(value) {
  return /^(?:~\/|\/|\.\.?\/|\$HOME(?:\/|$)|\$\{HOME\}(?:\/|$))/.test(String(value || '').trim())
}

export function evaluateTools(entries, options = {}) {
  const env = options.env || process.env
  const now = options.now || new Date()
  const staleDays = options.staleDays ?? 90
  const tools = []
  for (const entry of entries) {
    const name = String(entry.name || '').trim()
    const fields = entry.fields || {}
    const issues = []
    for (const field of REQUIRED_FIELDS) {
      const value = field === '名称' ? name : String(fields[field] || '').trim()
      if (!value) issues.push({ level: 'fail', code: 'missing-field', message: `缺少必填字段：${field}` })
    }
    const category = String(fields['类别'] || '').trim()
    if (category && !SIYUAN_TOOL_CATEGORIES.includes(category)) {
      issues.push({ level: 'warn', code: 'invalid-category', message: `类别不在约定分类中：${category}` })
    }
    const status = String(fields['状态'] || '').trim()
    if (status && !VALID_STATUS.has(status)) {
      issues.push({ level: 'warn', code: 'invalid-status', message: `状态不在约定值中：${status}` })
    }
    for (const field of ['初始化', '自检', '恢复']) {
      const value = String(fields[field] || '').trim()
      if (!value) {
        issues.push({ level: 'warn', code: 'missing-ops', message: `缺少 ${field}（盲区）` })
      } else if (/^待补/.test(value) || value === '待评估') {
        issues.push({ level: 'warn', code: 'pending-ops', message: `${field} 仍为待补（盲区）` })
      }
    }
    const docPath = String(fields['文档'] || '').trim()
    if (!docPath) {
      issues.push({ level: 'warn', code: 'missing-doc', message: '缺少思源工具文档路径（文档）' })
    } else if (!docPath.startsWith(`${SIYUAN_TOOLS_ROOT}/`)) {
      issues.push({ level: 'warn', code: 'doc-outside-mirror', message: `文档不在固定镜像目录：${docPath}` })
    } else if (name && !docPath.includes(name.replace(/[\\/]/g, '／'))) {
      issues.push({ level: 'warn', code: 'doc-mismatch', message: '文档路径未对应工具名，可能尚未同步' })
    }
    const location = fields['工程位置']
    if (location) {
      const text = String(location).trim()
      if (/^待补/.test(text)) {
        issues.push({ level: 'warn', code: 'pending-location', message: '工程位置仍为待补（盲区）' })
      } else if (isPathLike(text)) {
        const resolved = expandHomePath(text, env)
        if (!existsSync(resolved)) {
          issues.push({ level: 'warn', code: 'missing-path', message: `工程位置不存在：${text}` })
        }
      } else {
        issues.push({ level: 'warn', code: 'unverifiable-location', message: `工程位置不是可校验路径（盲区）：${text}` })
      }
    } else if (category === '本地软件' || category === '命令行') {
      issues.push({ level: 'warn', code: 'missing-location', message: '未登记工程位置（盲区）' })
    }
    const updated = String(fields['最近更新'] || '').trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(updated)) {
      const ts = Date.parse(`${updated}T00:00:00Z`)
      if (Number.isFinite(ts) && now.getTime() - ts > staleDays * 86400000) {
        issues.push({ level: 'warn', code: 'stale', message: `最近更新超过 ${staleDays} 天：${updated}` })
      }
    }
    const hasFail = issues.some((issue) => issue.level === 'fail')
    const hasWarn = issues.some((issue) => issue.level === 'warn')
    tools.push({
      name,
      category,
      status,
      fields,
      issues,
      state: hasFail ? 'fail' : hasWarn ? 'warn' : 'ok',
    })
  }
  const counts = { total: tools.length, ok: 0, warn: 0, fail: 0 }
  const statusCounts = {}
  const categoryCounts = {}
  for (const tool of tools) {
    counts[tool.state] += 1
    if (tool.status) statusCounts[tool.status] = (statusCounts[tool.status] || 0) + 1
    if (tool.category) categoryCounts[tool.category] = (categoryCounts[tool.category] || 0) + 1
  }
  return {
    ok: counts.fail === 0,
    total: counts.total,
    counts,
    statusCounts,
    categoryCounts,
    tools,
    issues: tools.flatMap((tool) => tool.issues.map((issue) => ({ tool: tool.name, ...issue }))),
  }
}

export function formatToolsReport(report) {
  const label = { ok: '正常', warn: '盲区', fail: '异常' }
  const lines = [
    `浑仪工具体检：共 ${report.total} 个工具（正常 ${report.counts.ok} / 盲区 ${report.counts.warn} / 异常 ${report.counts.fail}）`,
    `状态分布：${Object.entries(report.statusCounts).map(([key, value]) => `${key} ${value}`).join(' / ') || '无'}`,
    `分类分布：${Object.entries(report.categoryCounts).map(([key, value]) => `${key} ${value}`).join(' / ') || '无'}`,
  ]
  for (const tool of report.tools) {
    if (tool.issues.length === 0) continue
    lines.push('')
    lines.push(`[${label[tool.state]}] ${tool.name || '(未命名)'}${tool.category ? `（${tool.category}）` : ''}`)
    for (const issue of tool.issues) lines.push(`  - ${issue.message}`)
  }
  if (report.issues.length === 0) {
    lines.push('')
    lines.push('所有工具字段完整，运维盲区 0。')
  }
  return lines.join('\n')
}

async function connectToolsHub(options = {}) {
  const env = options.env || process.env
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const hub = hubUrls(env, options.hubUrl)
  const health = await checkHubHealth({ healthUrl: hub.healthUrl, timeoutMs: 2000, fetchImpl, env })
  if (!health.ok) throw new ToolsError(`MemPalace hub 不可用（${hub.healthUrl}）：${health.error}`)
  const client = createHubClient({ mcpUrl: hub.mcpUrl, healthUrl: hub.healthUrl, timeoutMs: 30000, fetchImpl, env })
  const id = await findHunyiDrawer(client, 'hunyi/tools')
  const content = await readDrawerContent(client, id)
  return { env, client, id, content, entries: parseEntries(content, '工具') }
}

export async function runToolsCheck(options = {}) {
  const stdout = options.stdout || process.stdout
  const { env, content, entries } = await connectToolsHub(options)
  const report = evaluateTools(entries, {
    env,
    now: options.now || new Date(),
    staleDays: options.staleDays,
  })
  if (options.json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    stdout.write(`${formatToolsReport(report)}\n`)
  }
  return { ok: report.ok, code: report.ok ? 0 : 1, report, entries, content }
}

export async function runToolsList(options = {}) {
  const stdout = options.stdout || process.stdout
  const { entries } = await connectToolsHub(options)
  const status = options.status ? String(options.status) : null
  const category = options.category ? String(options.category) : null
  const filtered = entries.filter((entry) => {
    if (status && entry.fields['状态'] !== status) return false
    if (category && entry.fields['类别'] !== category) return false
    return true
  })
  if (options.json) {
    stdout.write(`${JSON.stringify(filtered.map((entry) => ({ name: entry.name, ...entry.fields })), null, 2)}\n`)
  } else {
    stdout.write(`浑仪工具清单（${filtered.length}/${entries.length}）\n`)
    for (const entry of filtered) {
      const fields = entry.fields
      stdout.write(`- ${entry.name} [${fields['类别'] || '未分类'}/${fields['状态'] || '未知'}] ${fields['用途'] || ''}\n`)
      if (fields['调用方式']) stdout.write(`    调用：${fields['调用方式']}\n`)
      if (fields['文档']) stdout.write(`    文档：${fields['文档']}\n`)
    }
  }
  return { ok: true, code: 0, entries: filtered }
}
