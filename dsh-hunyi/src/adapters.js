/**
 * OpenCode 薄适配：仅在 AGENTS.md 中维护带标记的托管块（≤5 行指针），
 * 并检查 opencode.json(c) 是否配置了本机 MemPalace remote MCP。
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { confirmAction } from './confirm.js'
import { POINTER_TEXT } from './config.js'
import { writeReceipt } from './init.js'
import { hubUrls, resolveDshHome } from './paths.js'

export const BEGIN_MARKER = '<!-- hunyi:begin -->'
export const END_MARKER = '<!-- hunyi:end -->'

export class AdapterError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'AdapterError'
  }
}

function homeDir(env = process.env) {
  const value = env.HOME && String(env.HOME).trim()
  if (value) return path.resolve(value)
  return os.homedir()
}

/**
 * OpenCode 全局配置路径。支持用 HUNYI_OPENCODE_AGENTS / HUNYI_OPENCODE_CONFIG 覆盖（便于测试与自定义安装）。
 */
export function opencodePaths(env = process.env) {
  const configHome = env.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim()
    ? path.resolve(env.XDG_CONFIG_HOME)
    : path.join(homeDir(env) || '.', '.config')
  const dir = path.join(configHome, 'opencode')
  return {
    dir,
    agents: env.HUNYI_OPENCODE_AGENTS
      ? path.resolve(env.HUNYI_OPENCODE_AGENTS)
      : path.join(dir, 'AGENTS.md'),
    configJson: env.HUNYI_OPENCODE_CONFIG
      ? path.resolve(env.HUNYI_OPENCODE_CONFIG)
      : path.join(dir, 'opencode.json'),
    configJsonc: env.HUNYI_OPENCODE_CONFIG
      ? path.resolve(env.HUNYI_OPENCODE_CONFIG)
      : path.join(dir, 'opencode.jsonc'),
  }
}

function countOccurrences(text, needle) {
  let count = 0
  let index = 0
  while (true) {
    const found = text.indexOf(needle, index)
    if (found < 0) break
    count += 1
    index = found + needle.length
  }
  return count
}

/**
 * 检查 AGENTS.md 中的托管块状态。
 * @returns {{status:'absent'|'valid'|'malformed', start?:number, end?:number, inner?:string, text?:string, reason?:string}}
 */
export function inspectManagedBlock(content) {
  const text = String(content ?? '')
  const beginCount = countOccurrences(text, BEGIN_MARKER)
  const endCount = countOccurrences(text, END_MARKER)

  if (beginCount === 0 && endCount === 0) return { status: 'absent' }
  if (beginCount !== 1 || endCount !== 1) {
    return {
      status: 'malformed',
      reason: `标记必须各出现一次（begin=${beginCount}, end=${endCount}）`,
    }
  }
  const start = text.indexOf(BEGIN_MARKER)
  const end = text.indexOf(END_MARKER)
  if (end < start) {
    return { status: 'malformed', reason: '结束标记位于开始标记之前' }
  }
  const blockEnd = end + END_MARKER.length
  const inner = text.slice(start + BEGIN_MARKER.length, end).replace(/^\r?\n/, '').replace(/\r?\n$/, '')
  return {
    status: 'valid',
    start,
    end: blockEnd,
    inner,
    text: text.slice(start, blockEnd),
  }
}

export function renderManagedBlock(pointerText = POINTER_TEXT, eol = '\n') {
  const lines = String(pointerText).trim().split(/\r?\n/)
  return [BEGIN_MARKER, ...lines, END_MARKER].join(eol)
}

export function normalizeBlockText(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim()
}

/**
 * 在现有 AGENTS.md 文本中追加或更新托管块；只有标记区间会被改动。
 * @returns {{ok:boolean, content?:string, changed?:boolean, action?:'append'|'replace'|'unchanged', error?:string}}
 */
export function applyManagedBlock(existing, pointerText = POINTER_TEXT, eol = '\n') {
  const original = String(existing ?? '')
  const inspected = inspectManagedBlock(original)
  if (inspected.status === 'malformed') {
    return { ok: false, error: `AGENTS.md 托管块标记异常：${inspected.reason}` }
  }

  const block = renderManagedBlock(pointerText, eol)
  if (inspected.status === 'valid') {
    const next = original.slice(0, inspected.start) + block + original.slice(inspected.end)
    if (normalizeBlockText(original) === normalizeBlockText(next)) {
      return { ok: true, content: original, changed: false, action: 'unchanged' }
    }
    return { ok: true, content: next, changed: true, action: 'replace' }
  }

  let prefix = original
  if (prefix.length > 0) {
    if (!prefix.endsWith('\n')) prefix += eol
    if (!prefix.endsWith('\n\n')) prefix += eol
  }
  const next = `${prefix}${block}${eol}`
  return { ok: true, content: next, changed: true, action: 'append' }
}

export function removeManagedBlock(existing) {
  const original = String(existing ?? '')
  const inspected = inspectManagedBlock(original)
  if (inspected.status === 'malformed') {
    return { ok: false, error: `AGENTS.md 托管块标记异常：${inspected.reason}` }
  }
  if (inspected.status === 'absent') {
    return { ok: true, content: original, changed: false, action: 'absent' }
  }
  let before = original.slice(0, inspected.start)
  let after = original.slice(inspected.end)
  // 清理 apply 追加时生成的尾随换行与分隔空行，尽量恢复原文件。
  if (after === '\n' || after === '\r\n') {
    after = ''
    if (before.endsWith('\n\n')) before = before.slice(0, -1)
    else if (before.endsWith('\r\n\r\n')) before = before.slice(0, -2)
  }
  const next = before + after
  return { ok: true, content: next, changed: true, action: 'remove' }
}

/**
 * 轻量去除 JSONC 注释与尾随逗号（只用于读取配置做检查，不写回）。
 */
export function parseJsonc(text) {
  const source = String(text ?? '')
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    const next = source[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      i += 1
      while (i + 1 < source.length && source[i + 1] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    out += ch
  }

  // 去掉字符串外的尾随逗号
  let cleaned = ''
  inString = false
  escaped = false
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i]
    if (inString) {
      cleaned += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < out.length && /\s/.test(out[j])) j += 1
      if (out[j] === '}' || out[j] === ']') continue
    }
    cleaned += ch
  }
  return JSON.parse(cleaned)
}

export function checkOpenCodeMcp(env = process.env, options = {}) {
  const paths = options.paths || opencodePaths(env)
  const file = existsSync(paths.configJson) ? paths.configJson : paths.configJsonc
  const expected = options.expectedMcpUrl || hubUrls(env, options.hubUrl).mcpUrl
  if (!existsSync(file)) {
    return {
      configured: false,
      file,
      exists: false,
      error: '未找到 opencode.json / opencode.jsonc',
      expectedUrl: expected,
    }
  }
  try {
    const config = parseJsonc(readFileSync(file, 'utf8'))
    const candidate =
      config?.mcp?.servers?.mempalace ||
      config?.mcp?.mempalace ||
      null
    const url = typeof candidate?.url === 'string' ? candidate.url.replace(/\/+$/, '') : null
    const normalizedExpected = String(expected).replace(/\/+$/, '')
    const configured = Boolean(url && url === normalizedExpected)
    return {
      configured,
      file,
      exists: true,
      url,
      expectedUrl: normalizedExpected,
      error: url && !configured ? `mempalace URL 不一致：${url}` : configured ? null : '未配置 mcp.servers.mempalace',
    }
  } catch (error) {
    return {
      configured: false,
      file,
      exists: true,
      error: `配置解析失败：${error?.message || String(error)}`,
      expectedUrl: expected,
    }
  }
}

/**
 * 只读检查 OpenCode 适配状态，供 doctor 使用。
 */
export function inspectOpenCodeAdapter(options = {}) {
  const env = options.env || process.env
  const paths = options.paths || opencodePaths(env)
  const expectedMcpUrl = options.mcpUrl || hubUrls(env, options.hubUrl).mcpUrl
  const mcp = checkOpenCodeMcp(env, { paths, expectedMcpUrl })
  const agentsExists = existsSync(paths.agents)
  const agents = agentsExists ? readFileSync(paths.agents, 'utf8') : ''
  const block = inspectManagedBlock(agents)
  const expectedBlockText = normalizeBlockText(renderManagedBlock(POINTER_TEXT))
  const blockText = block.status === 'valid' ? normalizeBlockText(block.text) : null
  const matchesCurrent = block.status === 'valid' && blockText === expectedBlockText

  let status
  let check
  if (!agentsExists) {
    status = 'not-managed'
    check = {
      id: 'opencode-adapter',
      title: 'OpenCode 适配器',
      status: 'warn',
      message: `未找到 OpenCode AGENTS.md（${paths.agents}）；OpenCode 适配未接入（盲区）`,
      fix: '如需接入：先安装 OpenCode，再运行 hunyi setup opencode',
    }
  } else if (block.status === 'malformed') {
    status = 'malformed'
    check = {
      id: 'opencode-adapter',
      title: 'OpenCode 适配器',
      status: 'fail',
      message: `AGENTS.md 托管块标记异常：${block.reason}`,
      fix: `修复 ${paths.agents} 中的 ${BEGIN_MARKER} / ${END_MARKER} 标记后再运行 hunyi setup opencode`,
    }
  } else if (block.status === 'absent') {
    status = 'not-managed'
    check = {
      id: 'opencode-adapter',
      title: 'OpenCode 适配器',
      status: 'warn',
      message: `OpenCode 托管块未安装（${paths.agents}）；能力：inject + mcp（gate 待实测、audit 暂无）`,
      fix: '运行 hunyi setup opencode 预览并安装托管块',
    }
  } else if (!matchesCurrent) {
    status = 'drifted'
    check = {
      id: 'opencode-adapter',
      title: 'OpenCode 适配器',
      status: 'warn',
      message: 'OpenCode 托管块存在，但与当前浑仪入口指针不一致',
      fix: '运行 hunyi setup opencode 预览并更新托管块',
    }
  } else if (!mcp.configured) {
    status = 'partial'
    check = {
      id: 'opencode-adapter',
      title: 'OpenCode 适配器',
      status: 'warn',
      message: `OpenCode 托管块已安装，但 MemPalace MCP 未正确配置：${mcp.error}`,
      fix: `在 ${mcp.file} 的 mcp.servers.mempalace 中配置 url = ${expectedMcpUrl}`,
    }
  } else {
    status = 'active'
    check = {
      id: 'opencode-adapter',
      title: 'OpenCode 适配器',
      status: 'ok',
      message: `托管块已安装且与当前指针一致；MemPalace MCP 已配置（${mcp.url}）；能力：inject + mcp（gate 待实测、audit 暂无）`,
    }
  }

  return { paths, mcp, agentsExists, block, matchesCurrent, status, check }
}

function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}

function writeBackup(dshHome, target, content, now) {
  const dir = path.join(dshHome, 'hunyi', 'state', 'backups', 'opencode')
  mkdirSync(dir, { recursive: true })
  const backup = path.join(dir, `${path.basename(target)}.${timestampForFile(now)}.bak`)
  writeFileSync(backup, content, 'utf8')
  return backup
}

function atomicWrite(file, content, mode) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.hunyi-tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content, 'utf8')
  const targetMode = Number.isInteger(mode) ? mode : 0o644
  try {
    chmodSync(tmp, targetMode)
  } catch {
    // ignore chmod failure; content is already written
  }
  renameSync(tmp, file)
}

/**
 * hunyi setup opencode：预览 → 确认 → 写入/移除 AGENTS.md 托管块 → 读回校验。
 */
export async function runSetupOpenCode(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  const paths = options.paths || opencodePaths(env)
  const target = paths.agents
  const dryRun = Boolean(options.dryRun)
  const yes = Boolean(options.yes)
  const remove = Boolean(options.remove)
  const now = options.now || new Date()
  const pointerText = options.pointerText || POINTER_TEXT

  const existing = existsSync(target) ? readFileSync(target, 'utf8') : ''
  let next
  if (remove) {
    next = removeManagedBlock(existing)
  } else {
    next = applyManagedBlock(existing, pointerText)
  }
  if (!next.ok) throw new AdapterError(next.error)

  if (!next.changed) {
    stdout.write(`OpenCode 适配：${target}\n`)
    stdout.write(remove ? '未发现托管块，无需移除。\n' : '托管块已是最新，无需修改。\n')
    if (!remove) {
      const inspected = inspectManagedBlock(next.content)
      stdout.write(`目录中指针行数：${inspected.inner ? inspected.inner.split(/\r?\n/).length : 0}（要求 ≤5）\n`)
    }
    return { ok: true, code: 0, action: 'unchanged', changed: false, target }
  }

  const block = renderManagedBlock(pointerText)
  stdout.write(`OpenCode 适配目标：${target}\n`)
  stdout.write(`操作：${remove ? '移除托管块' : next.action === 'append' ? '追加托管块' : '更新托管块'}\n`)
  stdout.write('仅修改托管块区间，不覆盖文件中的其他内容。\n')
  if (!remove) {
    stdout.write('\n将写入的托管块（指针 4 行，≤5 行）：\n')
    stdout.write(`${block}\n`)
  }
  const mcp = checkOpenCodeMcp(env, { paths, expectedMcpUrl: options.expectedMcpUrl })
  if (!remove) {
    stdout.write(
      mcp.configured
        ? `MemPalace MCP 已配置：${mcp.url}\n`
        : `提示：MemPalace MCP 尚未正确配置（${mcp.error}）；请确保 ${mcp.file} 配置了 ${mcp.expectedUrl}\n`,
    )
  }

  if (dryRun) {
    stdout.write('\n[dry-run] 未修改任何文件。\n')
    return { ok: true, code: 0, dryRun: true, action: next.action, changed: false, target }
  }
  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || process.stdout,
    }))
    const accepted = await confirm('\n确认写入以上 OpenCode 托管块变更？[y/N] ')
    if (!accepted) {
      stdout.write('未确认，已取消；没有修改任何文件。\n')
      return { ok: false, code: 1, cancelled: true, action: next.action, changed: false, target }
    }
  }

  let mode
  let backup = null
  if (existsSync(target)) {
    mode = statSync(target).mode
    backup = writeBackup(dshHome, target, existing, now)
  }
  atomicWrite(target, next.content, mode)

  const readback = readFileSync(target, 'utf8')
  const checked = inspectManagedBlock(readback)
  if (remove) {
    if (checked.status !== 'absent') throw new AdapterError('移除后读回校验失败：托管块仍存在')
  } else if (checked.status !== 'valid' || normalizeBlockText(checked.text) !== normalizeBlockText(block)) {
    throw new AdapterError('写入后读回校验失败：托管块内容不一致')
  }

  const receipt = writeReceipt(
    dshHome,
    'opencode-setup',
    {
      kind: 'opencode-setup',
      action: next.action,
      target,
      backup,
      pointerLines: pointerText.split(/\r?\n/).length,
      mcpConfigured: mcp.configured,
    },
    { now },
  )
  stdout.write(`\n完成：${target} 已读回校验。\n`)
  if (backup) stdout.write(`备份：${backup}\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  return {
    ok: true,
    code: 0,
    action: next.action,
    changed: true,
    target,
    backup,
    receipt,
  }
}
