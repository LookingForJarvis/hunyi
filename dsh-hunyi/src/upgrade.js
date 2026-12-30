/**
 * hunyi upgrade：证据驱动的自我进化提案（只提案，不自动改规则）。
 * 从本地审计元数据与 hunyi/* 当前状态提取可验证的改进点，写入 hunyi/review 的
 * 「升级提案」记录；不修改 hunyi/core、skills、principles，需人工确认后再逐项评估。
 */
import { confirmAction } from './confirm.js'
import { checkHubHealth, createHubClient } from './hub.js'
import { parseToolJson, writeReceipt } from './init.js'
import { hubUrls, resolveDshHome } from './paths.js'
import {
  ReviewError,
  collectAuditEntries,
  findHunyiDrawer,
  formatAuditSummary,
  formatLocalDate,
  planRecordMerge,
  readDrawerContent,
  summarizeAudit,
  writeLocalBackup,
} from './review.js'

function countSectionEntries(content, heading) {
  const lines = String(content).split('\n')
  const start = lines.findIndex((line) => new RegExp(`^##\\s+${heading}\\s*$`).test(line.trim()))
  if (start < 0) return 0
  let end = lines.findIndex((line, index) => index > start && /^##\s+/.test(line.trim()))
  if (end < 0) end = lines.length
  return lines.slice(start + 1, end).filter((line) => /^###\s+/.test(line.trim())).length
}

export function buildUpgradeProposals({ stats, auditCount, coreCount, principlesCount, toolsCount, projectsCount, logCount, reviewCount, days }) {
  const proposals = []
  if (principlesCount === 0) {
    proposals.push({
      id: 'principles-empty',
      source: 'hunyi/principles',
      finding: '原则条目为空，三个复查点的“偏离提醒”目前没有可引用的原则与偏离信号。',
      proposal: '从思源原则类素材逐条提炼候选条目（原文/出处、可操作表述、偏离信号、复查点），经用户确认后写入 hunyi/principles。',
      diff: 'hunyi/principles：空模板 → 经确认的原则条目',
      risk: '低：只涉及 hunyi/principles，写入前预览并逐条确认',
    })
  }
  if (logCount === 0 || reviewCount === 0) {
    proposals.push({
      id: 'review-loop-empty',
      source: 'hunyi/log、hunyi/review、本地审计',
      finding: `本地审计已有 ${auditCount} 条元数据记录，但 hunyi/log 或 hunyi/review 仍不完整，说明周回顾闭环尚未沉淀。`,
      proposal: '每周固定运行 hunyi review（可加 --conclusion），把审计摘要与结论分别写入 hunyi/log 与 hunyi/review。',
      diff: '周回顾闭环：日志摘要与 review 记录按周补齐',
      risk: '低：仅追加/更新周回顾记录，不自动修改规则',
    })
  }
  if (toolsCount === 0 || projectsCount === 0) {
    proposals.push({
      id: 'sync-sources',
      source: 'hunyi/tools、hunyi/projects、思源固定目录',
      finding: `当前 hunyi/tools 有 ${toolsCount} 个条目、hunyi/projects 有 ${projectsCount} 个条目，至少一侧为空，可能尚未从固定来源同步。`,
      proposal: '运行 hunyi sync siyuan --dry-run 预览，再用 hunyi sync siyuan 同步思源工具表与项目目录。',
      diff: `hunyi/tools（${toolsCount}）与 hunyi/projects（${projectsCount}）从思源来源补齐`,
      risk: '低：只替换带“来源：思源”的受管条目，保留手工条目',
    })
  }
  if (auditCount === 0) {
    proposals.push({
      id: 'audit-empty',
      source: '本地审计 JSONL',
      finding: `最近 ${days} 天没有本地审计记录，可能是尚未使用 MemPalace 工具，或 dsh 插件/audit 未生效。`,
      proposal: '运行 hunyi doctor --profile desktop 检查插件、审计目录与 hub，再在 dsh 里触发一次真实 MemPalace 读取/写入。',
      diff: '本地审计：无记录 → 确认 dsh 插件与审计链路正常',
      risk: '低：仅检查与验证，不修改规则',
    })
  }
  if (stats.gate.deny > 0 || stats.result.denied > 0) {
    proposals.push({
      id: 'gate-denied',
      source: '本地审计元数据',
      finding: `最近 ${days} 天出现门禁拒绝：gate deny ${stats.gate.deny}，result denied ${stats.result.denied}。`,
      proposal: '回看被拒的 MemPalace 写入调用，确认是用户主动拒绝还是工具/提示词设计导致的误触发；必要时调整 skill 的写入流程或白名单策略。',
      diff: '规则/流程提案：待人工确认（不自动改 core/skills）',
      risk: '中：可能涉及权限边界与写入流程，需逐条确认',
    })
  }
  if (stats.result.error > 0) {
    proposals.push({
      id: 'tool-errors',
      source: '本地审计元数据',
      finding: `最近 ${days} 天有 ${stats.result.error} 次工具执行失败（error）。`,
      proposal: '查看失败对应的工具与错误码（审计仅记录元数据），判断是参数格式、hub 连接还是工具定义需要调整。',
      diff: '流程/工具提案：待人工确认',
      risk: '中：需要结合具体工具错误上下文判断',
    })
  }
  if (coreCount === 0) {
    proposals.push({
      id: 'core-missing',
      source: 'hunyi/core',
      finding: 'MemPalace 缺少 hunyi/core 核心规则条目。',
      proposal: '运行 hunyi init 补齐缺失种子（不覆盖已有条目）。',
      diff: 'hunyi/core：缺失 → 写入核心定义种子',
      risk: '低：仅补缺失 key',
    })
  }
  return proposals
}

function renderProposalEntry({ heading, days, stats, proposals }) {
  const lines = [
    `### ${heading}`,
    `- 证据范围：最近 ${days} 天本地审计 ${stats.total} 条 + hunyi/* 当前状态`,
    formatAuditSummary(stats),
    '- 说明：仅提案，未自动修改 hunyi/core、skills、principles 或任何配置文件。',
  ]
  proposals.forEach((item, index) => {
    lines.push(`#### 提案 ${index + 1} · ${item.id}`)
    lines.push(`- 来源：${item.source}`)
    lines.push(`- 发现：${item.finding}`)
    lines.push(`- 建议：${item.proposal}`)
    lines.push(`- 差异预览：${item.diff}`)
    lines.push(`- 风险：${item.risk}`)
  })
  return lines.join('\n')
}

export async function runUpgrade(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const now = options.now || new Date()
  const days = options.days ?? 30
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new ReviewError('--days 必须是 1–365 的整数')
  const dryRun = Boolean(options.dryRun)
  const yes = Boolean(options.yes)

  const { entries } = collectAuditEntries({ dshHome, now, days })
  const stats = summarizeAudit(entries)
  const hub = hubUrls(env, options.hubUrl)
  const health = await checkHubHealth({ healthUrl: hub.healthUrl, timeoutMs: 2000, fetchImpl })
  if (!health.ok) throw new ReviewError(`MemPalace hub 不可用（${hub.healthUrl}）：${health.error}`)
  const client = createHubClient({ mcpUrl: hub.mcpUrl, healthUrl: hub.healthUrl, timeoutMs: 60000, fetchImpl })

  const drawers = {}
  for (const key of ['hunyi/core', 'hunyi/principles', 'hunyi/tools', 'hunyi/projects', 'hunyi/log', 'hunyi/review']) {
    const id = await findHunyiDrawer(client, key)
    drawers[key] = { id, content: await readDrawerContent(client, id) }
  }
  const counts = {
    coreCount: countSectionEntries(drawers['hunyi/core'].content, '数据索引') || 1,
    principlesCount: countSectionEntries(drawers['hunyi/principles'].content, '条目'),
    toolsCount: countSectionEntries(drawers['hunyi/tools'].content, '工具'),
    projectsCount: countSectionEntries(drawers['hunyi/projects'].content, '项目'),
    logCount: countSectionEntries(drawers['hunyi/log'].content, '记录'),
    reviewCount: countSectionEntries(drawers['hunyi/review'].content, '记录'),
  }
  const proposals = buildUpgradeProposals({ stats, auditCount: entries.length, days, ...counts })
  stdout.write(`浑仪升级提案（只提案，不自动改规则；证据：最近 ${days} 天审计 ${entries.length} 条）\n`)
  stdout.write(`当前状态：principles ${counts.principlesCount} / tools ${counts.toolsCount} / projects ${counts.projectsCount} / log ${counts.logCount} / review ${counts.reviewCount}\n`)
  if (proposals.length === 0) {
    stdout.write('暂无升级提案：当前未发现需要提出的改进点。\n')
    return { ok: true, code: 0, changed: false, proposals: [] }
  }
  for (const [index, item] of proposals.entries()) {
    stdout.write(`\n${index + 1}. [${item.id}] ${item.proposal}\n`)
    stdout.write(`   来源：${item.source}\n   发现：${item.finding}\n   差异：${item.diff}\n   风险：${item.risk}\n`)
  }

  const heading = `升级提案 · ${formatLocalDate(now)}`
  const entryText = renderProposalEntry({ heading, days, stats, proposals })
  const review = drawers['hunyi/review']
  const plan = planRecordMerge(review.content, {
    placeholder: '（暂无周回顾记录）',
    entryHeading: heading,
    entryText,
  })
  stdout.write(`\nhunyi/review：${plan.action}（${heading}）\n`)
  if (!plan.changed) {
    stdout.write('今日升级提案已是最新，无需写入。\n')
    return { ok: true, code: 0, changed: false, proposals }
  }
  if (dryRun) {
    stdout.write('\n[dry-run] 未写入任何数据；未修改规则。\n')
    return { ok: true, code: 0, dryRun: true, changed: false, proposals }
  }
  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || process.stdout,
    }))
    const accepted = await confirm('\n确认把以上升级提案写入 hunyi/review？（仅记录提案，不自动改规则）[y/N] ')
    if (!accepted) {
      stdout.write('未确认，已取消；没有写入任何数据。\n')
      return { ok: false, code: 1, cancelled: true, proposals }
    }
  }

  const backup = writeLocalBackup(dshHome, 'hunyi/review', review.content, now, 'upgrade')
  const result = await client.callTool('mempalace_update_drawer', {
    drawer_id: review.id,
    content: plan.content,
  })
  const payload = parseToolJson(result, 'mempalace_update_drawer')
  if (payload.success === false) throw new ReviewError(`hunyi/review 写入失败：${payload.error || '未知错误'}`)
  const readback = await readDrawerContent(client, review.id)
  if (readback.trim() !== plan.content.trim()) throw new ReviewError('hunyi/review 写入后读回校验失败')
  const receipt = writeReceipt(
    dshHome,
    'upgrade',
    {
      kind: 'upgrade',
      days,
      heading,
      proposalIds: proposals.map((item) => item.id),
      action: plan.action,
      backup,
      note: '只记录提案；未修改 core/skills/principles',
    },
    { now },
  )
  stdout.write(`已写入并读回校验：hunyi/review（${plan.action}）\n`)
  stdout.write(`备份：${backup}\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  stdout.write('完成：仅记录升级提案，未自动修改任何规则。\n')
  return { ok: true, code: 0, changed: true, proposals, written: [{ key: 'hunyi/review', drawerId: review.id, action: plan.action }], backup, receipt }
}
