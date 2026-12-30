/**
 * 项目健康与聚焦建议（纯函数）：检查进行中数量上限、下一步/卡点/最近更新，
 * 输出确定性的“聚焦建议”，供 hunyi projects check 与 review/upgrade 使用。
 */
const VALID_STATUS = new Set(['进行中', '完成', '归档'])

function parseDate(value) {
  const text = String(value || '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return Date.parse(`${text}T00:00:00Z`)
  const ts = Date.parse(text)
  return Number.isFinite(ts) ? ts : null
}

function missingValue(value) {
  const text = String(value || '').trim()
  return !text || text === '待补充' || text === '未知'
}

function noBlocker(value) {
  const text = String(value || '').trim()
  return !text || text === '无'
}

export function evaluateProjects(entries, options = {}) {
  const now = options.now || new Date()
  const activeLimit = options.activeLimit ?? 3
  const staleDays = options.staleDays ?? 30
  const projects = []
  let activeCount = 0
  let missingNext = 0
  let missingBlockerText = 0
  let withBlocker = 0
  let staleCount = 0
  const counts = { 进行中: 0, 完成: 0, 归档: 0, 其他: 0 }

  for (const entry of entries) {
    const name = String(entry.name || '').trim()
    const fields = entry.fields || {}
    const status = String(fields['状态'] || '未知').trim()
    const next = String(fields['下一步'] || '').trim()
    const blocker = String(fields['卡点'] || '').trim()
    const updated = String(fields['最近更新'] || '').trim()
    if (status in counts) counts[status] += 1
    else counts['其他'] += 1

    const issues = []
    if (!VALID_STATUS.has(status)) {
      issues.push({ level: 'warn', code: 'invalid-status', message: `状态不在约定值中：${status}` })
    }
    if (status === '进行中') {
      activeCount += 1
      if (missingValue(next)) {
        missingNext += 1
        issues.push({ level: 'warn', code: 'missing-next', message: '缺少下一步' })
      }
      if (blocker && !noBlocker(blocker)) {
        withBlocker += 1
        issues.push({ level: 'info', code: 'blocker', message: `卡点：${blocker}` })
      } else if (missingValue(blocker)) {
        missingBlockerText += 1
      }
      const ts = parseDate(updated)
      if (ts === null) {
        staleCount += 1
        issues.push({ level: 'warn', code: 'missing-updated', message: '缺少最近更新日期' })
      } else if (now.getTime() - ts > staleDays * 86400000) {
        staleCount += 1
        issues.push({ level: 'warn', code: 'stale', message: `超过 ${staleDays} 天未更新（${updated}）` })
      }
    }
    projects.push({ name, status, next, blocker, updated, issues })
  }

  const issues = []
  if (activeCount > activeLimit) {
    issues.push({
      level: 'warn',
      code: 'too-many-active',
      message: `进行中项目 ${activeCount} 个，超过建议上限 ≤${activeLimit}`,
    })
  }
  const suggestions = []
  if (activeCount > activeLimit) {
    suggestions.push(`进行中项目 ${activeCount} 个（建议 ≤${activeLimit}）：优先聚焦并归档/暂停低优先级项目`)
  }
  for (const project of projects) {
    if (project.status !== '进行中') continue
    if (project.blocker && !noBlocker(project.blocker)) {
      suggestions.push(`先解决卡点：${project.name} — ${project.blocker}`)
    }
    if (missingValue(project.next)) {
      suggestions.push(`补全下一步：${project.name}`)
    }
    const ts = parseDate(project.updated)
    if (ts === null || now.getTime() - ts > staleDays * 86400000) {
      suggestions.push(`复核是否继续/归档：${project.name}（最近更新 ${project.updated || '缺失'}）`)
    }
  }
  if (suggestions.length === 0 && activeCount <= activeLimit) {
    suggestions.push('进行中项目在建议上限内；可结合收件箱/关注判断是否立项')
  }

  return {
    ok: !issues.some((issue) => issue.level === 'fail'),
    total: projects.length,
    counts,
    activeCount,
    activeLimit,
    staleDays,
    metrics: {
      missingNext,
      withBlocker,
      missingBlocker: missingBlockerText,
      stale: staleCount,
    },
    projects,
    issues,
    suggestions,
  }
}

export function formatProjectsReport(report) {
  const lines = [
    `浑仪项目健康：共 ${report.total} 个（进行中 ${report.counts['进行中']} / 完成 ${report.counts['完成']} / 归档 ${report.counts['归档']}${report.counts['其他'] ? ` / 其他 ${report.counts['其他']}` : ''}）`,
    `建议上限：进行中 ≤${report.activeLimit}；当前 ${report.activeCount} 个；下一步待补 ${report.metrics.missingNext} 个；卡点 ${report.metrics.withBlocker} 个；超过 ${report.staleDays} 天未更新 ${report.metrics.stale} 个`,
  ]
  for (const issue of report.issues) lines.push(`[警告] ${issue.message}`)
  for (const project of report.projects) {
    const warnings = project.issues.filter((issue) => issue.level !== 'info')
    if (warnings.length === 0) continue
    lines.push(`- ${project.name}（${project.status}）：${warnings.map((item) => item.message).join('；')}`)
  }
  lines.push('')
  lines.push('聚焦建议：')
  for (const suggestion of report.suggestions) lines.push(`  - ${suggestion}`)
  return lines.join('\n')
}
