/**
 * hunyi projects check / list：只读查看 hunyi/projects 与项目健康、聚焦建议。
 */
import { parseEntries } from './dashboard.js'
import { checkHubHealth, createHubClient } from './hub.js'
import { hubUrls } from './paths.js'
import { evaluateProjects, formatProjectsReport } from './projects-health.js'
import { findHunyiDrawer, readDrawerContent } from './review.js'

export class ProjectsError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'ProjectsError'
  }
}

async function connectProjectsHub(options = {}) {
  const env = options.env || process.env
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const hub = hubUrls(env, options.hubUrl)
  const health = await checkHubHealth({ healthUrl: hub.healthUrl, timeoutMs: 2000, fetchImpl, env })
  if (!health.ok) throw new ProjectsError(`MemPalace hub 不可用（${hub.healthUrl}）：${health.error}`)
  const client = createHubClient({ mcpUrl: hub.mcpUrl, healthUrl: hub.healthUrl, timeoutMs: 30000, fetchImpl, env })
  const id = await findHunyiDrawer(client, 'hunyi/projects')
  const content = await readDrawerContent(client, id)
  return { client, id, content, entries: parseEntries(content, '项目') }
}

export async function runProjectsCheck(options = {}) {
  const stdout = options.stdout || process.stdout
  const { entries } = await connectProjectsHub(options)
  const report = evaluateProjects(entries, {
    now: options.now || new Date(),
    activeLimit: options.activeLimit,
    staleDays: options.staleDays,
  })
  if (options.json) stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else stdout.write(`${formatProjectsReport(report)}\n`)
  return { ok: report.ok, code: report.ok ? 0 : 1, report, entries }
}

export async function runProjectsList(options = {}) {
  const stdout = options.stdout || process.stdout
  const { entries } = await connectProjectsHub(options)
  const status = options.status ? String(options.status) : null
  const filtered = entries.filter((entry) => !status || entry.fields['状态'] === status)
  if (options.json) {
    stdout.write(`${JSON.stringify(filtered.map((entry) => ({ name: entry.name, ...entry.fields })), null, 2)}\n`)
  } else {
    stdout.write(`浑仪项目清单（${filtered.length}/${entries.length}）\n`)
    for (const entry of filtered) {
      const fields = entry.fields
      stdout.write(`- ${entry.name} [${fields['状态'] || '未知'}] 下一步：${fields['下一步'] || '待补充'}；卡点：${fields['卡点'] || '无'}；更新：${fields['最近更新'] || '未知'}\n`)
    }
  }
  return { ok: true, code: 0, entries: filtered }
}
