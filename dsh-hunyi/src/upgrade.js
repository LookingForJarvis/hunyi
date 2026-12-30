/**
 * hunyi upgrade：证据驱动的自我进化提案（只提案，不自动改规则）。
 * - 默认：从本地审计元数据与 hunyi/* 当前状态提取可验证的改进点，写入 hunyi/review；
 * - --proposals <file>：合并 agent/LLM 生成的结构化提案（可带 apply.key/content）；
 * - --json：输出证据与提案 JSON（供 agent 生成更完整的规则 diff）；
 * - upgrade apply <file>：对带 apply 的提案逐项确认、备份、写入并读回校验。
 * 不自动修改核心规则；应用也必须逐项确认。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { importExternalAudit } from './audit-import.js'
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

const ALLOWED_STATIC_KEYS = new Set([
  'hunyi/core',
  'hunyi/principles',
  'hunyi/tools',
  'hunyi/projects',
  'hunyi/log',
  'hunyi/review',
])

export function isAllowedApplyKey(key) {
  if (typeof key !== 'string') return false
  if (ALLOWED_STATIC_KEYS.has(key)) return true
  return /^hunyi\/skills\/[a-z0-9][a-z0-9-]{0,63}$/.test(key)
}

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
      proposal: '运行 hunyi doctor --profile desktop 检查插件、审计目录与 hub，再在 dsh 里触发一次真实 MemPalace 读取/写入；其他 agent 可运行 hunyi audit import 导入本地会话元数据。',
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

function requireNonEmptyString(value, label, index) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ReviewError(`提案 ${index + 1} 缺少有效字段：${label}`)
  }
  return value.trim()
}

export function normalizeProposal(item, index = 0) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new ReviewError(`提案 ${index + 1} 必须是对象`)
  }
  const id = requireNonEmptyString(item.id, 'id', index)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) {
    throw new ReviewError(`提案 ${index + 1} 的 id 只能包含字母数字与 . _ -：${id}`)
  }
  const normalized = {
    id,
    source: requireNonEmptyString(item.source, 'source', index),
    finding: requireNonEmptyString(item.finding, 'finding', index),
    proposal: requireNonEmptyString(item.proposal, 'proposal', index),
    diff: requireNonEmptyString(item.diff, 'diff', index),
    risk: requireNonEmptyString(item.risk, 'risk', index),
  }
  if (item.apply !== undefined) {
    if (!item.apply || typeof item.apply !== 'object' || Array.isArray(item.apply)) {
      throw new ReviewError(`提案 ${id} 的 apply 必须是对象`)
    }
    const key = requireNonEmptyString(item.apply.key, 'apply.key', index)
    if (!isAllowedApplyKey(key)) {
      throw new ReviewError(`提案 ${id} 的 apply.key 不在允许范围：${key}`)
    }
    const content = item.apply.content
    if (typeof content !== 'string' || !content.trim()) {
      throw new ReviewError(`提案 ${id} 的 apply.content 必须是非空字符串`)
    }
    normalized.apply = { key, content }
  }
  return normalized
}

export function loadProposalsFile(file) {
  if (!file || typeof file !== 'string') throw new ReviewError('缺少提案文件路径')
  const resolved = path.resolve(file)
  let raw
  try {
    raw = readFileSync(resolved, 'utf8')
  } catch (error) {
    throw new ReviewError(`无法读取提案文件 ${resolved}：${error?.message || String(error)}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new ReviewError(`提案文件不是有效 JSON：${error?.message || String(error)}`)
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.proposals) ? parsed.proposals : null
  if (!list) throw new ReviewError('提案文件必须是数组或包含 proposals 数组的对象')
  const proposals = []
  const seen = new Set()
  for (const [index, item] of list.entries()) {
    const proposal = normalizeProposal(item, index)
    if (seen.has(proposal.id)) throw new ReviewError(`提案 id 重复：${proposal.id}`)
    seen.add(proposal.id)
    proposals.push(proposal)
  }
  return { file: resolved, proposals }
}

export function buildLineDiff(oldText, newText, options = {}) {
  const maxLines = options.maxLines ?? 24
  const a = String(oldText ?? '').replace(/\n$/, '').split('\n')
  const b = String(newText ?? '').replace(/\n$/, '').split('\n')
  const n = a.length
  const m = b.length
  let ops = []
  if (n * m > 400000) {
    const counts = new Map()
    for (const line of a) counts.set(line, (counts.get(line) || 0) + 1)
    const addedLines = []
    let removed = 0
    for (const line of b) {
      if (counts.get(line) > 0) counts.set(line, counts.get(line) - 1)
      else addedLines.push(line)
    }
    for (const line of a) {
      if (counts.get(line) > 0) {
        removed += 1
        counts.set(line, counts.get(line) - 1)
      }
    }
    const previewLines = addedLines.slice(0, maxLines).map((line) => `+ ${line}`)
    if (addedLines.length > maxLines) previewLines.push(`… 还有 ${addedLines.length - maxLines} 行变更`)
    return {
      added: addedLines.length,
      removed,
      unchanged: Math.min(n, m),
      preview: previewLines.join('\n') || '（仅删除行，详情请查看备份）',
      truncated: addedLines.length > maxLines,
    }
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', line: a[i] })
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'remove', line: a[i] })
      i += 1
    } else {
      ops.push({ type: 'add', line: b[j] })
      j += 1
    }
  }
  while (i < n) {
    ops.push({ type: 'remove', line: a[i] })
    i += 1
  }
  while (j < m) {
    ops.push({ type: 'add', line: b[j] })
    j += 1
  }
  const added = ops.filter((op) => op.type === 'add').length
  const removed = ops.filter((op) => op.type === 'remove').length
  const unchanged = ops.filter((op) => op.type === 'equal').length
  const changed = ops.filter((op) => op.type !== 'equal')
  const previewLines = changed.slice(0, maxLines).map((op) => `${op.type === 'add' ? '+' : '-'} ${op.line}`)
  if (changed.length > maxLines) previewLines.push(`… 还有 ${changed.length - maxLines} 行变更`)
  return {
    added,
    removed,
    unchanged,
    preview: previewLines.join('\n'),
    truncated: changed.length > maxLines,
  }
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
    if (item.apply) {
      lines.push(`- 可应用目标：${item.apply.key}（需先预览，再用 hunyi upgrade apply 逐项确认）`)
    }
  })
  return lines.join('\n')
}

function serializeStats(stats) {
  const { tools, targets, durationSum, durationCount, ...rest } = stats
  return rest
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

  if (options.importExternal !== false) {
    try {
      await importExternalAudit({ env, dshHome, now, days, ...(options.auditImportOptions || {}) })
    } catch {
      // 外部审计导入失败不阻断升级提案
    }
  }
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

  const proposalFiles = [options.proposalFile, options.proposalsFile].filter(Boolean)
  if (proposalFiles.length > 1) throw new ReviewError('一次只能传入一个提案文件')
  const external = proposalFiles.length > 0 ? loadProposalsFile(proposalFiles[0]).proposals : []
  const heuristic = buildUpgradeProposals({ stats, auditCount: entries.length, days, ...counts })
  const seen = new Set()
  const proposals = []
  for (const item of [...external, ...heuristic]) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    proposals.push(item)
  }

  if (options.json) {
    const evidence = {
      generatedAt: now.toISOString(),
      days,
      audit: { total: stats.total, ...serializeStats(stats) },
      counts: {
        core: counts.coreCount,
        principles: counts.principlesCount,
        tools: counts.toolsCount,
        projects: counts.projectsCount,
        log: counts.logCount,
        review: counts.reviewCount,
      },
      proposals: proposals.map((item) => ({
        id: item.id,
        source: item.source,
        finding: item.finding,
        proposal: item.proposal,
        diff: item.diff,
        risk: item.risk,
        ...(item.apply ? { apply: { key: item.apply.key, chars: item.apply.content.length } } : {}),
      })),
    }
    stdout.write(`${JSON.stringify(evidence, null, 2)}\n`)
    return { ok: true, code: 0, changed: false, json: true, evidence, proposals }
  }

  stdout.write(`浑仪升级提案（只提案，不自动改规则；证据：最近 ${days} 天审计 ${entries.length} 条）\n`)
  stdout.write(`当前状态：principles ${counts.principlesCount} / tools ${counts.toolsCount} / projects ${counts.projectsCount} / log ${counts.logCount} / review ${counts.reviewCount}\n`)
  if (external.length > 0) stdout.write(`合并外部提案：${external.length} 条（来自 ${proposalFiles[0]}）\n`)
  if (proposals.length === 0) {
    stdout.write('暂无升级提案：当前未发现需要提出的改进点。\n')
    return { ok: true, code: 0, changed: false, proposals: [] }
  }
  for (const [index, item] of proposals.entries()) {
    stdout.write(`\n${index + 1}. [${item.id}] ${item.proposal}\n`)
    stdout.write(`   来源：${item.source}\n   发现：${item.finding}\n   差异：${item.diff}\n   风险：${item.risk}\n`)
    if (item.apply) stdout.write(`   可应用目标：${item.apply.key}（升级提案写入 hunyi/review 后，用 hunyi upgrade apply 逐项确认）\n`)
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
      externalProposals: external.map((item) => item.id),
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

/**
 * hunyi upgrade apply <file>：逐项确认应用带 apply 的提案（白名单 key，备份 + 读回）。
 */
export async function applyUpgradeProposals(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const now = options.now || new Date()
  const dryRun = Boolean(options.dryRun)
  const yes = Boolean(options.yes)
  const { file, proposals: all } = loadProposalsFile(options.proposalFile)
  let proposals = all.filter((item) => item.apply)
  if (options.id) {
    proposals = proposals.filter((item) => item.id === options.id)
    if (proposals.length === 0) throw new ReviewError(`提案文件中没有匹配的可应用提案：${options.id}`)
  }
  if (proposals.length === 0) {
    throw new ReviewError(`提案文件 ${file} 中没有带 apply 的提案`)
  }

  const hub = hubUrls(env, options.hubUrl)
  const health = await checkHubHealth({ healthUrl: hub.healthUrl, timeoutMs: 2000, fetchImpl })
  if (!health.ok) throw new ReviewError(`MemPalace hub 不可用（${hub.healthUrl}）：${health.error}`)
  const client = createHubClient({ mcpUrl: hub.mcpUrl, healthUrl: hub.healthUrl, timeoutMs: 60000, fetchImpl })

  stdout.write(`浑仪升级提案应用（逐项确认；来源：${file}）\n`)
  const results = []
  const applied = []
  for (const [index, proposal] of proposals.entries()) {
    const key = proposal.apply.key
    const drawerId = await findHunyiDrawer(client, key)
    const current = await readDrawerContent(client, drawerId)
    const next = proposal.apply.content
    const same = current.trim() === next.trim()
    const diff = same ? null : buildLineDiff(current, next, { maxLines: options.maxDiffLines ?? 20 })
    stdout.write(`\n${index + 1}. [${proposal.id}] → ${key}\n`)
    stdout.write(`   说明：${proposal.proposal}\n`)
    stdout.write(`   风险：${proposal.risk}\n`)
    if (same) {
      stdout.write('   目标内容已一致，无需应用。\n')
      results.push({ id: proposal.id, key, action: 'unchanged' })
      continue
    }
    stdout.write(`   差异：+${diff.added} / -${diff.removed} 行（${current.length} → ${next.length} 字符）\n`)
    if (diff.preview) {
      for (const line of diff.preview.split('\n')) stdout.write(`     ${line}\n`)
    }
    if (dryRun) {
      results.push({ id: proposal.id, key, action: 'would-apply' })
      continue
    }
    if (!yes) {
      const confirm = options.confirm || ((question) => confirmAction(question, {
        input: options.input || process.stdin,
        output: options.output || process.stdout,
      }))
      const accepted = await confirm(`\n确认把提案 ${proposal.id} 应用到 ${key}？（将先备份并读回校验）[y/N] `)
      if (!accepted) {
        stdout.write('   未确认，跳过该提案。\n')
        results.push({ id: proposal.id, key, action: 'declined' })
        continue
      }
    }
    const backup = writeLocalBackup(dshHome, key, current, now, 'upgrade-apply')
    const result = await client.callTool('mempalace_update_drawer', {
      drawer_id: drawerId,
      content: next,
    })
    const payload = parseToolJson(result, 'mempalace_update_drawer')
    if (payload.success === false) throw new ReviewError(`${key} 写入失败：${payload.error || '未知错误'}`)
    const readback = await readDrawerContent(client, drawerId)
    if (readback.trim() !== next.trim()) throw new ReviewError(`${key} 写入后读回校验失败`)
    stdout.write(`   已写入并读回校验：${key}\n   备份：${backup}\n`)
    const record = { id: proposal.id, key, action: 'applied', backup, beforeChars: current.length, afterChars: next.length }
    results.push(record)
    applied.push(record)
  }

  if (dryRun) {
    stdout.write('\n[dry-run] 未写入任何数据，也未修改规则。\n')
    return { ok: true, code: 0, dryRun: true, changed: false, results }
  }

  let reviewRecord = null
  if (applied.length > 0 && options.recordReview !== false) {
    const heading = `升级提案应用 · ${formatLocalDate(now)}`
    const lines = [
      `### ${heading}`,
      ...applied.map((item) => `- 已应用：${item.id} → ${item.key}（${item.beforeChars} → ${item.afterChars} 字符）`),
      '- 说明：逐项确认后应用；写入前已备份，写入后已读回校验。',
      '- 来源：hunyi upgrade apply',
    ]
    const reviewId = await findHunyiDrawer(client, 'hunyi/review')
    const reviewCurrent = await readDrawerContent(client, reviewId)
    const reviewPlan = planRecordMerge(reviewCurrent, {
      placeholder: '（暂无周回顾记录）',
      entryHeading: heading,
      entryText: lines.join('\n'),
    })
    if (reviewPlan.changed) {
      const reviewBackup = writeLocalBackup(dshHome, 'hunyi/review', reviewCurrent, now, 'upgrade-apply')
      const update = await client.callTool('mempalace_update_drawer', {
        drawer_id: reviewId,
        content: reviewPlan.content,
      })
      const payload = parseToolJson(update, 'mempalace_update_drawer')
      if (payload.success === false) throw new ReviewError(`hunyi/review 写入失败：${payload.error || '未知错误'}`)
      const readback = await readDrawerContent(client, reviewId)
      if (readback.trim() !== reviewPlan.content.trim()) throw new ReviewError('hunyi/review 写入后读回校验失败')
      reviewRecord = { key: 'hunyi/review', drawerId: reviewId, action: reviewPlan.action, backup: reviewBackup }
      stdout.write(`\n已记录应用到 hunyi/review（${reviewPlan.action}）；备份：${reviewBackup}\n`)
    }
  }

  const receipt = writeReceipt(
    dshHome,
    'upgrade-apply',
    {
      kind: 'upgrade-apply',
      proposalFile: file,
      results,
      applied: applied.map((item) => ({ id: item.id, key: item.key, backup: item.backup })),
      reviewRecord,
    },
    { now },
  )
  stdout.write(`\n完成：应用 ${applied.length} 项，跳过/未确认 ${results.filter((item) => item.action === 'declined').length} 项，已一致 ${results.filter((item) => item.action === 'unchanged').length} 项。\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  return { ok: true, code: 0, changed: applied.length > 0, results, applied, reviewRecord, receipt }
}
