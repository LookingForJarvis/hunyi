/**
 * hunyi init：只对缺失的 hunyi/* 逻辑 key 提出种子草案，经预览 + 确认后写入 MemPalace，
 * 提交后读回验证；已有语义数据绝不覆盖。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { confirmAction } from './confirm.js'
import { checkHubHealth, createHubClient, toolResultText } from './hub.js'
import { hunyiStateDir, hubUrls, resolveDshHome } from './paths.js'
import { loadSeeds, resolveDrawerKey } from './seeds.js'
import { formatWriterInspection, inspectMemPalaceWriters } from './writers.js'

export class InitError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'InitError'
  }
}

export function parseToolJson(result, label = 'tool') {
  if (!result || result.isError) {
    const text = result ? toolResultText(result) : ''
    throw new InitError(`${label} 返回错误${text ? `：${text.slice(0, 300)}` : ''}`)
  }
  const text = toolResultText(result)
  if (!text.trim()) throw new InitError(`${label} 返回空结果`)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new InitError(`${label} 返回了无法解析的 JSON：${error?.message || String(error)}`)
  }
}

function assertToolSuccess(payload, label) {
  if (payload && payload.success === false) {
    throw new InitError(`${label} 失败：${payload.error || '未知错误'}`)
  }
  return payload
}

/**
 * 读取 wing_hunyi 的全部逻辑抽屉，按逻辑 key 归类。
 */
export async function inspectHunyiKeys(client) {
  const pages = []
  let offset = 0
  const limit = 100
  for (let page = 0; page < 100; page += 1) {
    const result = await client.callTool('mempalace_list_drawers', {
      wing: 'wing_hunyi',
      limit,
      offset,
    })
    const payload = assertToolSuccess(parseToolJson(result, 'mempalace_list_drawers'), 'mempalace_list_drawers')
    const drawers = Array.isArray(payload.drawers) ? payload.drawers : []
    pages.push(...drawers)
    const total = Number.isFinite(payload.total) ? payload.total : null
    offset += drawers.length
    if (drawers.length === 0) break
    if (total !== null && offset >= total) break
    if (drawers.length < limit && total === null) break
  }

  const existing = new Map()
  const unmapped = []
  for (const drawer of pages) {
    const sourceFile = drawer?.metadata?.source_file
    const key = resolveDrawerKey(drawer)
    const record = {
      key,
      drawerId: drawer.drawer_id || null,
      room: drawer.room || drawer.metadata?.room || null,
      sourceFile: typeof sourceFile === 'string' ? sourceFile : null,
    }
    if (!key) {
      unmapped.push(record)
      continue
    }
    const list = existing.get(key) || []
    list.push(record)
    existing.set(key, list)
  }

  const duplicates = []
  for (const [key, list] of existing.entries()) {
    if (list.length > 1) duplicates.push({ key, drawers: list })
  }

  return {
    allDrawers: pages.length,
    existing,
    duplicates,
    unmapped,
  }
}

/**
 * 规划种子写入：已有 key 全部跳过；duplicates 不覆盖并标出。
 */
export function planSeedChanges(inspection, seeds = loadSeeds()) {
  const present = []
  const missing = []
  const duplicates = []
  for (const seed of seeds) {
    const list = inspection.existing.get(seed.key) || []
    if (list.length === 0) {
      missing.push(seed)
    } else {
      present.push({ key: seed.key, drawerId: list[0].drawerId, room: list[0].room })
      if (list.length > 1) duplicates.push({ key: seed.key, drawers: list })
    }
  }
  return { present, missing, duplicates, seeds }
}

export function formatSeedPreview(plan) {
  const lines = []
  if (plan.present.length > 0) {
    lines.push(`已存在的 hunyi key（${plan.present.length} 个，跳过不覆盖）：`)
    for (const item of plan.present) {
      lines.push(`  = ${item.key}${item.drawerId ? ` (${item.drawerId})` : ''}`)
    }
  }
  if (plan.missing.length > 0) {
    lines.push(`将新增的种子 key（${plan.missing.length} 个，仅写入缺失项）：`)
    for (const seed of plan.missing) {
      lines.push(`  + ${seed.key} → wing_hunyi/${seed.room}（${seed.title}）`)
    }
  } else {
    lines.push('全部 hunyi/* 种子 key 已存在，无需写入。')
  }
  if (plan.duplicates.length > 0) {
    lines.push('发现重复 key（不覆盖，请人工检查）：')
    for (const item of plan.duplicates) {
      lines.push(`  ! ${item.key}: ${item.drawers.map((d) => d.drawerId).join(', ')}`)
    }
  }
  return lines.join('\n')
}

/**
 * 写入缺失种子并读回校验。
 */
export async function applySeedPlan(client, plan, options = {}) {
  const onProgress = options.onProgress || (() => {})
  const added = []
  for (const seed of plan.missing) {
    onProgress(`正在写入 ${seed.key} ...`)
    const result = await client.callTool('mempalace_add_drawer', {
      wing: 'wing_hunyi',
      room: seed.room,
      content: seed.content,
      source_file: seed.key,
      added_by: 'hunyi',
    })
    const payload = assertToolSuccess(parseToolJson(result, 'mempalace_add_drawer'), 'mempalace_add_drawer')
    added.push({
      key: seed.key,
      drawerId: payload.drawer_id || null,
      alreadyExists: payload.reason === 'already_exists',
    })
  }

  const readback = await inspectHunyiKeys(client)
  const missingAfter = []
  for (const item of added) {
    const found = readback.existing.get(item.key)
    if (!found || found.length === 0) missingAfter.push(item.key)
  }
  if (missingAfter.length > 0) {
    throw new InitError(`写入后读回校验失败，缺少：${missingAfter.join('、')}`)
  }
  return { added, readback }
}

export function writeReceipt(dshHome, name, data, options = {}) {
  const now = options.now || new Date()
  const dir = path.join(hunyiStateDir(dshHome), 'receipts')
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const file = path.join(dir, `${name}-${stamp}.json`)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(
      file,
      `${JSON.stringify({ ...data, createdAt: now.toISOString() }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    )
    return file
  } catch {
    return null
  }
}

/**
 * `hunyi init` / `hunyi install` 共用的种子阶段。
 * 返回 { cancelled, wrote, plan, readback, added, receipt }。
 */
export async function runSeedStage(options) {
  const {
    client,
    dshHome,
    yes = false,
    dryRun = false,
    confirm,
    stdout = process.stdout,
    label = 'init',
    receiptExtra = {},
    onProgress,
  } = options

  const seeds = options.seeds || loadSeeds()
  const inspection = await inspectHunyiKeys(client)
  const plan = planSeedChanges(inspection, seeds)
  stdout.write(`\n${formatSeedPreview(plan)}\n`)

  if (plan.missing.length === 0) {
    return { cancelled: false, wrote: false, plan, readback: inspection, added: [], receipt: null }
  }

  if (dryRun) {
    stdout.write('\n[dry-run] 未写入任何数据。\n')
    return { cancelled: false, wrote: false, plan, readback: inspection, added: [], receipt: null }
  }

  if (!yes) {
    const ok = confirm
      ? await confirm('确认写入以上缺失的 hunyi/* 种子？[y/N] ')
      : await confirmAction('确认写入以上缺失的 hunyi/* 种子？[y/N] ', {
          input: options.input,
          output: options.output,
        })
    if (!ok) {
      stdout.write('未确认，已取消；没有写入任何数据。\n')
      return { cancelled: true, wrote: false, plan, readback: inspection, added: [], receipt: null }
    }
  }

  if (onProgress) onProgress('正在写入缺失的 hunyi/* 种子；首次写入可能需要下载 embedding 模型，请稍候...')
  const { added, readback } = await applySeedPlan(client, plan, { onProgress })
  const receipt = writeReceipt(
    dshHome,
    label,
    {
      kind: label,
      added,
      skippedExisting: plan.present.map((item) => item.key),
      ...receiptExtra,
    },
    { now: options.now },
  )
  return { cancelled: false, wrote: true, plan, readback, added, receipt }
}

/**
 * 独立 `hunyi init` 命令：要求 MemPalace hub 已就绪。
 */
export async function runInit(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const dshHome = options.dshHome || resolveDshHome(env)
  const { base, mcpUrl, healthUrl } = options.hubUrl
    ? {
        base: String(options.hubUrl).replace(/\/+$/, ''),
        mcpUrl: `${String(options.hubUrl).replace(/\/+$/, '')}/mcp`,
        healthUrl: `${String(options.hubUrl).replace(/\/+$/, '')}/healthz`,
      }
    : hubUrls(env)

  const health = await checkHubHealth({
    healthUrl,
    timeoutMs: options.healthTimeoutMs ?? 1500,
    fetchImpl,
  })
  if (!health.ok) {
    throw new InitError(
      `MemPalace hub 不可用（${healthUrl}）：${health.error}。请先运行 hunyi install 或启动本机 MemPalace HTTP hub。`,
    )
  }

  const client = options.client || createHubClient({
    mcpUrl,
    healthUrl,
    timeoutMs: options.writeTimeoutMs ?? 600000,
    fetchImpl,
  })

  const writers = options.writerInspection || inspectMemPalaceWriters({ env })
  stdout.write(`MemPalace hub 就绪：${base}\n`)
  stdout.write(`单写者检查：${formatWriterInspection(writers)}\n`)
  if (writers.available !== false && (writers.hubCount > 1 || writers.stdioCount > 0)) {
    throw new InitError(
      `检测到多个 MemPalace 写者（hub ${writers.hubCount} 个，stdio ${writers.stdioCount} 个）；请只保留一个本机 HTTP hub，关闭额外写者后重试`,
    )
  }
  const stage = await runSeedStage({
    client,
    dshHome,
    yes: options.yes,
    dryRun: options.dryRun,
    confirm: options.confirm,
    stdout,
    ...(options.input ? { input: options.input } : {}),
    ...(options.output ? { output: options.output } : {}),
    label: 'init',
    receiptExtra: { hubUrl: base },
    onProgress: options.onProgress || ((message) => stdout.write(`${message}\n`)),
    now: options.now,
  })

  if (stage.cancelled) return { ok: false, cancelled: true, ...stage }
  if (stage.wrote) {
    stdout.write(`\n完成：新增 ${stage.added.length} 个 key，已读回校验。\n`)
    if (stage.receipt) stdout.write(`回执：${stage.receipt}\n`)
  }
  return { ok: true, ...stage }
}
