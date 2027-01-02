/**
 * OpenCode 薄适配：
 * 1. 仅在 AGENTS.md 中维护带标记的托管块（≤5 行入口指针）；
 * 2. 在 opencode.json 的 permissions 中追加受管写门禁规则：
 *    mempalace_* → ask，hub 标记 readOnlyHint 的工具 → allow（规则由 setup opencode 管理）。
 * 3. 在 opencode.json / opencode.jsonc 中补齐/更新本机 MemPalace remote MCP（保留其他 MCP），
 *    并维护带 hunyi:managed 标记的 /hunyi 斜杠命令。
 */
import {
  existsSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { confirmAction } from './confirm.js'
import { POINTER_TEXT } from './config.js'
import { atomicWriteFile, uniqueBackupPath, writePrivateFile } from './fs-util.js'
import { buildWhitelist, checkHubHealth, createHubClient } from './hub.js'
import { writeReceipt } from './init.js'
import { hunyiStateDir, hubUrls, resolveDshHome } from './paths.js'

export const BEGIN_MARKER = '<!-- hunyi:begin -->'
export const END_MARKER = '<!-- hunyi:end -->'
export const OPENCODE_SERVER_NAME = 'mempalace'
export const OPENCODE_COMMAND_MARKER = '<!-- hunyi:managed -->'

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
    commandsDir: env.HUNYI_OPENCODE_COMMAND_DIR
      ? path.resolve(env.HUNYI_OPENCODE_COMMAND_DIR)
      : path.join(dir, 'commands'),
    commandFile: env.HUNYI_OPENCODE_COMMAND
      ? path.resolve(env.HUNYI_OPENCODE_COMMAND)
      : env.HUNYI_OPENCODE_COMMAND_DIR
        ? path.join(path.resolve(env.HUNYI_OPENCODE_COMMAND_DIR), 'hunyi.md')
        : path.join(dir, 'commands', 'hunyi.md'),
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
 * 轻量去除 JSONC 注释与尾随逗号（用于读取配置做检查；写回仅支持纯 JSON）。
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

function skipJsoncTrivia(text, index) {
  let i = index
  while (i < text.length) {
    const ch = text[i]
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i = Math.min(text.length, i + 2)
      continue
    }
    break
  }
  return i
}

function scanJsoncStringEnd(text, start) {
  let i = start + 1
  let escaped = false
  while (i < text.length) {
    const ch = text[i]
    if (escaped) escaped = false
    else if (ch === '\\') escaped = true
    else if (ch === '"') return i + 1
    i += 1
  }
  throw new Error('未闭合字符串')
}

function scanJsoncValueEnd(text, start) {
  const ch = text[start]
  if (ch === '"') return scanJsoncStringEnd(text, start)
  if (ch === '{' || ch === '[') {
    let depth = 0
    let i = start
    while (i < text.length) {
      const c = text[i]
      if (c === '"') {
        i = scanJsoncStringEnd(text, i)
        continue
      }
      if (c === '/' && text[i + 1] === '/') {
        i += 2
        while (i < text.length && text[i] !== '\n') i += 1
        continue
      }
      if (c === '/' && text[i + 1] === '*') {
        i += 2
        while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
        i += 2
        continue
      }
      if (c === '{' || c === '[') depth += 1
      else if (c === '}' || c === ']') {
        depth -= 1
        if (depth === 0) return i + 1
      }
      i += 1
    }
    throw new Error('未闭合对象或数组')
  }
  let i = start
  while (i < text.length) {
    const c = text[i]
    if (c === ',' || c === '}' || c === ']' || /\s/.test(c)) break
    if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) break
    i += 1
  }
  return i
}

function lineIndentInfo(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  const before = text.slice(lineStart, index)
  const leading = /^[ \t]*/.exec(text.slice(lineStart))?.[0] || ''
  if (/^[ \t]*$/.test(before)) return { lineStart, indent: before }
  return { lineStart: null, indent: leading }
}

function getJsoncObjectMembers(text, objectStart, closeIndex) {
  const members = []
  let i = skipJsoncTrivia(text, objectStart + 1)
  if (i >= closeIndex) return { members, closeIndex }
  while (i < closeIndex) {
    if (text[i] !== '"') throw new Error(`JSONC 对象在偏移 ${i} 处缺少键`)
    const keyStart = i
    const keyEnd = scanJsoncStringEnd(text, i)
    const key = JSON.parse(text.slice(keyStart, keyEnd))
    const colon = skipJsoncTrivia(text, keyEnd)
    if (text[colon] !== ':') throw new Error(`JSONC 键 ${key} 后缺少冒号`)
    const valueStart = skipJsoncTrivia(text, colon + 1)
    const valueEnd = scanJsoncValueEnd(text, valueStart)
    members.push({ key, keyStart, keyEnd, valueStart, valueEnd })
    i = skipJsoncTrivia(text, valueEnd)
    if (text[i] === ',') {
      i = skipJsoncTrivia(text, i + 1)
      if (i >= closeIndex) break
      continue
    }
    break
  }
  return { members, closeIndex }
}

function getJsoncRoot(text) {
  const start = skipJsoncTrivia(text, 0)
  if (text[start] !== '{') throw new Error('配置根必须是对象')
  const end = scanJsoncValueEnd(text, start)
  return { start, closeIndex: end - 1, end }
}

function indentJsonValue(value, memberIndent) {
  const raw = JSON.stringify(value, null, 2)
  return raw
    .split('\n')
    .map((line, index) => (index === 0 ? line : `${memberIndent}${line}`))
    .join('\n')
}

function insertJsoncMember(text, objectStart, closeIndex, key, value) {
  const { members } = getJsoncObjectMembers(text, objectStart, closeIndex)
  const objectLine = lineIndentInfo(text, objectStart)
  let memberIndent = `${objectLine.indent}  `
  if (members.length > 0) {
    const firstLine = lineIndentInfo(text, members[0].keyStart)
    if (firstLine.lineStart !== null) memberIndent = firstLine.indent
  }
  const formatted = indentJsonValue(value, memberIndent)
  const prop = `${JSON.stringify(key)}: ${formatted}`
  let working = text
  let effectiveClose = closeIndex
  if (members.length > 0) {
    const last = members[members.length - 1]
    const afterLast = skipJsoncTrivia(working, last.valueEnd)
    if (working[afterLast] !== ',') {
      working = `${working.slice(0, last.valueEnd)},${working.slice(last.valueEnd)}`
      effectiveClose += 1
    }
  }
  const closeLine = lineIndentInfo(working, effectiveClose)
  if (closeLine.lineStart !== null) {
    const insertAt = closeLine.lineStart
    return `${working.slice(0, insertAt)}${memberIndent}${prop}\n${working.slice(insertAt)}`
  }
  return `${working.slice(0, effectiveClose)}\n${memberIndent}${prop}\n${objectLine.indent}${working.slice(effectiveClose)}`
}

function replaceJsoncValue(text, member, value) {
  const line = lineIndentInfo(text, member.keyStart)
  const formatted = indentJsonValue(value, line.indent)
  return `${text.slice(0, member.valueStart)}${formatted}${text.slice(member.valueEnd)}`
}

function removeJsoncMember(text, objectStart, closeIndex, key) {
  const info = getJsoncObjectMembers(text, objectStart, closeIndex)
  const idx = info.members.findIndex((member) => member.key === key)
  if (idx < 0) return { text, changed: false }
  const member = info.members[idx]
  const keyLine = lineIndentInfo(text, member.keyStart)
  const wholeLine = keyLine.lineStart !== null
  const afterValue = skipJsoncTrivia(text, member.valueEnd)
  const hadTrailingComma = text[afterValue] === ','
  let end = hadTrailingComma ? afterValue + 1 : member.valueEnd
  if (hadTrailingComma) {
    let probe = afterValue + 1
    probe = skipJsoncTrivia(text, probe)
    // 区分“分隔下一个成员”的逗号与“尾随逗号”
    if (probe < closeIndex) end = afterValue + 1
  }
  let start = wholeLine ? keyLine.lineStart : member.keyStart
  if (wholeLine) {
    let after = end
    while (after < text.length && /[ \t]/.test(text[after])) after += 1
    if (text[after] === '\r') after += 1
    if (text[after] === '\n') after += 1
    end = after
  }
  let next = text.slice(0, start) + text.slice(end)
  if (idx > 0) {
    const prev = info.members[idx - 1]
    const comma = skipJsoncTrivia(text, prev.valueEnd)
    if (text[comma] === ',') {
      let keepComma = false
      if (!wholeLine && hadTrailingComma) {
        const probe = skipJsoncTrivia(text, afterValue + 1)
        if (probe < closeIndex) keepComma = true
      }
      if (!keepComma) next = next.slice(0, comma) + next.slice(comma + 1)
    }
  }
  return { text: next, changed: true }
}

function setJsoncPathInObject(text, objectStart, closeIndex, pathParts, value) {
  const { members } = getJsoncObjectMembers(text, objectStart, closeIndex)
  const key = pathParts[0]
  const member = members.find((item) => item.key === key)
  if (pathParts.length === 1) {
    if (member) return replaceJsoncValue(text, member, value)
    return insertJsoncMember(text, objectStart, closeIndex, key, value)
  }
  if (member) {
    if (text[member.valueStart] !== '{') {
      throw new Error(`JSONC 路径 ${pathParts.join('.')} 的 ${key} 不是对象`)
    }
    const childClose = scanJsoncValueEnd(text, member.valueStart) - 1
    return setJsoncPathInObject(text, member.valueStart, childClose, pathParts.slice(1), value)
  }
  let nested = value
  for (let i = pathParts.length - 1; i >= 1; i -= 1) nested = { [pathParts[i]]: nested }
  return insertJsoncMember(text, objectStart, closeIndex, key, nested)
}

function setJsoncPath(text, pathParts, value) {
  const root = getJsoncRoot(text)
  return setJsoncPathInObject(text, root.start, root.closeIndex, pathParts, value)
}

function deleteJsoncPath(text, pathParts) {
  const root = getJsoncRoot(text)
  function walk(currentText, objectStart, closeIndex, parts) {
    const info = getJsoncObjectMembers(currentText, objectStart, closeIndex)
    const member = info.members.find((item) => item.key === parts[0])
    if (!member) return { text: currentText, changed: false }
    if (parts.length === 1) return removeJsoncMember(currentText, objectStart, closeIndex, parts[0])
    if (currentText[member.valueStart] !== '{') return { text: currentText, changed: false }
    const childClose = scanJsoncValueEnd(currentText, member.valueStart) - 1
    return walk(currentText, member.valueStart, childClose, parts.slice(1))
  }
  return walk(text, root.start, root.closeIndex, pathParts)
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function applyJsoncUpdates(raw, updates) {
  let text = raw
  for (const update of updates) {
    if (update.value === undefined) {
      text = deleteJsoncPath(text, update.path).text
    } else {
      text = setJsoncPath(text, update.path, update.value)
    }
  }
  return text
}

function resolveConfigFile(paths) {
  if (existsSync(paths.configJson)) return paths.configJson
  if (existsSync(paths.configJsonc)) return paths.configJsonc
  return paths.configJson
}

// ───────────────────────── OpenCode /hunyi 斜杠命令 ─────────────────────────

export function renderOpenCodeCommand() {
  return `---
description: 浑仪（Hunyi）入口：规则 / 项目 / 工具 / 周回顾 / 升级 / 帮助
---
${OPENCODE_COMMAND_MARKER}
你正在通过浑仪斜杠命令处理：\`$ARGUMENTS\`

执行约定：
1. 命中触发后按需加载 MemPalace 工具，先读 \`hunyi/core\`，再按索引只读当前请求所需的最小条目。
2. 无参数或“帮助”：列出浑仪当前能力与用法示例，不写入任何内容。
3. 新建项目 / 更新项目 / 周回顾 / 给建议 / 浑仪升级：按 \`hunyi/core\` 与对应共享 skill 执行。
4. 写入 MemPalace 前先预览并得到确认；不要复制规则正文，不要修改思源或配置文件。
`
}

export function inspectOpenCodeCommand(paths) {
  const file = paths.commandFile
  if (!file || !existsSync(file)) {
    return { status: 'absent', file: file || null, exists: false, managed: false }
  }
  const content = readFileSync(file, 'utf8')
  const managed = content.includes(OPENCODE_COMMAND_MARKER)
  if (!managed) return { status: 'unmanaged', file, exists: true, managed: false }
  const matches = content.trim() === renderOpenCodeCommand().trim()
  return { status: matches ? 'managed' : 'drifted', file, exists: true, managed: true, matches }
}

export function planOpenCodeCommand(options = {}) {
  const paths = options.paths
  const remove = Boolean(options.remove)
  const file = paths.commandFile
  const expected = renderOpenCodeCommand()
  const info = inspectOpenCodeCommand(paths)
  if (remove) {
    if (info.status === 'absent') return { ok: true, file, action: 'absent', changed: false }
    if (info.status === 'unmanaged') {
      return {
        ok: true,
        file,
        action: 'skip-unmanaged',
        changed: false,
        warning: `保留非托管命令文件：${file}`,
      }
    }
    return { ok: true, file, action: 'remove', changed: true }
  }
  if (info.status === 'unmanaged') {
    return {
      ok: false,
      file,
      error: `已存在非托管的 OpenCode 命令文件：${file}；请先合并或移走后重试`,
    }
  }
  if (info.status === 'managed') return { ok: true, file, action: 'unchanged', changed: false }
  return {
    ok: true,
    file,
    action: info.status === 'drifted' ? 'update' : 'add',
    changed: true,
    content: expected,
  }
}

export function checkOpenCodeMcp(env = process.env, options = {}) {
  const paths = options.paths || opencodePaths(env)
  const file = resolveConfigFile(paths)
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
    const candidate = config?.mcp?.servers?.mempalace || config?.mcp?.mempalace || null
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

// ───────────────────────── OpenCode permissions 写门禁 ─────────────────────────

function normalizeRule(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null
  if (typeof rule.action !== 'string' || typeof rule.resource !== 'string' || typeof rule.effect !== 'string') {
    return null
  }
  return { action: rule.action, resource: rule.resource, effect: rule.effect }
}

function ruleEquals(a, b) {
  const left = normalizeRule(a)
  const right = normalizeRule(b)
  return Boolean(left && right && left.action === right.action && left.resource === right.resource && left.effect === right.effect)
}

function rulesArrayEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!ruleEquals(a[i], b[i])) return false
  }
  return true
}

export function buildOpenCodeGateRules(readOnlyToolNames, options = {}) {
  const serverName = options.serverName || OPENCODE_SERVER_NAME
  const names = [...new Set((Array.isArray(readOnlyToolNames) ? readOnlyToolNames : [])
    .filter((name) => typeof name === 'string' && /^[A-Za-z0-9_-]+$/.test(name)))]
    .sort()
  return [
    { action: `${serverName}_*`, resource: '*', effect: 'ask' },
    ...names.map((name) => ({
      action: `${serverName}_${name}`,
      resource: '*',
      effect: 'allow',
    })),
  ]
}

function stripTrailingGateBlock(permissions, serverName) {
  const broad = { action: `${serverName}_*`, resource: '*', effect: 'ask' }
  for (let i = permissions.length - 1; i >= 0; i -= 1) {
    if (!ruleEquals(permissions[i], broad)) continue
    const tail = permissions.slice(i + 1)
    const allAllowedReadOnly = tail.every((rule) => {
      const normalized = normalizeRule(rule)
      return (
        normalized &&
        normalized.resource === '*' &&
        normalized.effect === 'allow' &&
        normalized.action.startsWith(`${serverName}_`) &&
        normalized.action !== `${serverName}_*`
      )
    })
    if (allAllowedReadOnly) return permissions.slice(0, i)
  }
  return permissions
}

function gateStatePath(dshHome) {
  return path.join(hunyiStateDir(dshHome), 'opencode-gate.json')
}

function readGateState(dshHome) {
  const file = gateStatePath(dshHome)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeGateState(dshHome, state) {
  const file = gateStatePath(dshHome)
  atomicWriteFile(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  return file
}

/**
 * 读取 hub 实际工具清单并生成安全策略（只读工具 + 稳定策略指纹）。
 * 只读分类由 buildWhitelist 统一完成：重复冲突拒绝、关键写工具静态强制写入。
 */
export async function fetchHubToolPolicy(options = {}) {
  const env = options.env || process.env
  const fetchImpl = options.hubFetchImpl || options.fetchImpl || globalThis.fetch
  const { mcpUrl, healthUrl } = hubUrls(env, options.hubUrl)
  const timeoutMs = options.hubTimeoutMs ?? 3000
  const prefix = options.prefix || 'mcp__mempalace__'
  const health = await checkHubHealth({ healthUrl, timeoutMs, fetchImpl, env })
  if (!health.ok) {
    throw new AdapterError(`MemPalace hub 不可用，无法生成适配器写门禁策略（${healthUrl}）：${health.error}`)
  }
  try {
    const client = createHubClient({ mcpUrl, healthUrl, timeoutMs: Math.max(timeoutMs, 10000), fetchImpl, env })
    const tools = await client.listTools()
    const whitelist = buildWhitelist(tools, { prefix })
    const readOnlyTools = whitelist.readOnly
      .filter((fullName) => fullName !== `${prefix}load_tools`)
      .map((fullName) => fullName.slice(prefix.length))
    return { tools, whitelist, readOnlyTools, fingerprint: whitelist.version }
  } catch (error) {
    throw new AdapterError(`读取 hub 工具清单失败，无法生成适配器写门禁策略：${error?.message || String(error)}`)
  }
}

/**
 * 读取 hub 的实际工具清单并取安全分类后的只读工具名。
 */
export async function fetchReadOnlyToolNames(options = {}) {
  const policy = await fetchHubToolPolicy(options)
  return policy.readOnlyTools
}

/**
 * 规划 opencode.json 的 permissions 变更（不修改文件）。
 */
export function planOpenCodeGateConfig(options = {}) {
  const paths = options.paths
  const dshHome = options.dshHome || resolveDshHome(options.env)
  const serverName = options.serverName || OPENCODE_SERVER_NAME
  const remove = Boolean(options.remove)
  const configFile = resolveConfigFile(paths)

  if (!existsSync(configFile)) {
    return { ok: false, error: `未找到 OpenCode 配置文件：${configFile}` }
  }
  const raw = readFileSync(configFile, 'utf8')
  let config
  let pureJson = true
  try {
    config = JSON.parse(raw)
  } catch {
    pureJson = false
    try {
      config = parseJsonc(raw)
    } catch (error) {
      return {
        ok: false,
        error: `${path.basename(configFile)} 不是有效 JSON/JSONC：${error?.message || String(error)}`,
      }
    }
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, error: 'OpenCode 配置根必须是 JSON 对象' }
  }
  const currentHasPermissionsField = Object.prototype.hasOwnProperty.call(config, 'permissions')
  const existing = config.permissions === undefined ? [] : config.permissions
  if (!Array.isArray(existing)) {
    return { ok: false, error: 'OpenCode 配置中的 permissions 必须是数组' }
  }

  const state = readGateState(dshHome)
  const hadPermissionsField = state && typeof state.hadPermissionsField === 'boolean'
    ? state.hadPermissionsField
    : currentHasPermissionsField
  const previousManaged = Array.isArray(state?.managedRules) ? state.managedRules : []
  let base = existing.filter((rule) => !previousManaged.some((managed) => ruleEquals(managed, rule)))
  base = stripTrailingGateBlock(base, serverName)

  let rules = []
  if (!remove) {
    if (!Array.isArray(options.readOnlyTools)) {
      return { ok: false, error: '缺少 hub 只读工具清单，无法生成 OpenCode 写门禁' }
    }
    rules = buildOpenCodeGateRules(options.readOnlyTools, { serverName })
  }

  const nextPermissions = [...base, ...rules]
  let nextConfig = { ...config, permissions: nextPermissions }
  if (nextPermissions.length === 0 && remove && !hadPermissionsField) {
    delete nextConfig.permissions
  }
  const permissionsChanged = !rulesArrayEqual(existing, nextPermissions)
    || (remove && nextPermissions.length === 0 && !hadPermissionsField && currentHasPermissionsField)

  // OpenCode MCP 配置：纯 JSON 时可安全补齐/更新 mcp.servers.mempalace；不改其他字段。
  const expectedMcpUrl = String(options.expectedMcpUrl || 'http://127.0.0.1:8765/mcp').replace(/\/+$/, '')
  const existingMcp = config.mcp && typeof config.mcp === 'object' && !Array.isArray(config.mcp)
    ? config.mcp
    : null
  const existingServers = existingMcp?.servers && typeof existingMcp.servers === 'object' && !Array.isArray(existingMcp.servers)
    ? existingMcp.servers
    : null
  let mcpChanged = false
  let addedMcpServer = false
  let removedMcpServer = false
  if (remove && state?.addedMcpServer && existingServers?.mempalace) {
    const servers = { ...existingServers }
    delete servers.mempalace
    nextConfig = { ...nextConfig, mcp: { ...existingMcp, servers } }
    mcpChanged = true
    removedMcpServer = true
  } else if (!remove) {
    const existingEntry = existingServers?.mempalace
    if (!existingEntry) {
      nextConfig = {
        ...nextConfig,
        mcp: {
          ...(existingMcp || {}),
          servers: {
            ...(existingServers || {}),
            mempalace: { type: 'remote', url: expectedMcpUrl },
          },
        },
      }
      mcpChanged = true
      addedMcpServer = true
    } else {
      const nextEntry = { ...existingEntry, type: 'remote', url: expectedMcpUrl }
      if (existingEntry.url !== expectedMcpUrl || existingEntry.type !== 'remote') {
        nextConfig = {
          ...nextConfig,
          mcp: {
            ...existingMcp,
            servers: {
              ...existingServers,
              mempalace: nextEntry,
            },
          },
        }
        mcpChanged = true
      }
    }
  }

  const changed = permissionsChanged || mcpChanged
  let nextContent
  if (!pureJson) {
    const updates = []
    if (permissionsChanged) {
      const deletePermissions = remove && nextPermissions.length === 0 && !hadPermissionsField
      updates.push(deletePermissions
        ? { path: ['permissions'], value: undefined }
        : { path: ['permissions'], value: nextPermissions })
    }
    if (mcpChanged) {
      if (removedMcpServer) updates.push({ path: ['mcp', 'servers', 'mempalace'], value: undefined })
      else if (addedMcpServer) updates.push({ path: ['mcp', 'servers', 'mempalace'], value: { type: 'remote', url: expectedMcpUrl } })
      else updates.push({ path: ['mcp', 'servers', 'mempalace'], value: nextConfig.mcp.servers.mempalace })
    }
    if (updates.length > 0) {
      try {
        const patched = applyJsoncUpdates(raw, updates)
        const parsed = parseJsonc(patched)
        if (canonicalJson(parsed) !== canonicalJson(nextConfig)) {
          throw new Error('改写结果与预期配置不一致')
        }
        nextContent = patched.endsWith('\n') ? patched : `${patched}\n`
      } catch (error) {
        return {
          ok: false,
          error: `JSONC 配置无法安全改写（未修改文件）：${error?.message || String(error)}`,
        }
      }
    } else {
      nextContent = raw
    }
  } else {
    nextContent = `${JSON.stringify(nextConfig, null, 2)}\n`
  }
  return {
    ok: true,
    file: configFile,
    config,
    nextConfig,
    nextContent,
    isJsonc: !pureJson,
    changed,
    permissionsChanged,
    mcpChanged,
    addedMcpServer,
    removedMcpServer,
    expectedMcpUrl,
    rules,
    readOnlyCount: rules.length > 0 ? rules.length - 1 : 0,
    hadPermissionsField,
    previousManaged,
    raw,
  }
}

/**
 * 检查 opencode.json(c) 的写门禁权限规则。
 */
export function inspectOpenCodeGate(options = {}) {
  const env = options.env || process.env
  const paths = options.paths || opencodePaths(env)
  const dshHome = options.dshHome || resolveDshHome(env)
  const serverName = options.serverName || OPENCODE_SERVER_NAME
  const configFile = resolveConfigFile(paths)

  if (!existsSync(configFile)) {
    return {
      status: 'missing',
      check: {
        id: 'opencode-gate',
        title: 'OpenCode 写门禁',
        status: 'warn',
        message: `未找到 OpenCode 配置文件（${configFile}）；写门禁无法配置（盲区）`,
        fix: '先配置 OpenCode，再运行 hunyi setup opencode',
      },
    }
  }

  let config
  try {
    config = parseJsonc(readFileSync(configFile, 'utf8'))
  } catch (error) {
    return {
      status: 'malformed',
      check: {
        id: 'opencode-gate',
        title: 'OpenCode 写门禁',
        status: 'warn',
        message: `OpenCode 配置无法解析：${error?.message || String(error)}`,
        fix: `检查 ${configFile} 的 JSON 格式`,
      },
    }
  }
  if (config.permissions !== undefined && !Array.isArray(config.permissions)) {
    return {
      status: 'malformed',
      check: {
        id: 'opencode-gate',
        title: 'OpenCode 写门禁',
        status: 'warn',
        message: 'OpenCode permissions 不是数组，写门禁无法确认',
        fix: `修正 ${configFile} 的 permissions 字段`,
      },
    }
  }
  const permissions = Array.isArray(config.permissions) ? config.permissions : []

  if (!Array.isArray(options.readOnlyTools)) {
    const broad = { action: `${serverName}_*`, resource: '*', effect: 'ask' }
    const hasBroad = permissions.some((rule) => ruleEquals(rule, broad))
    return hasBroad
      ? {
          status: 'unknown',
          check: {
            id: 'opencode-gate',
            title: 'OpenCode 写门禁',
            status: 'warn',
            message: `已发现 ${serverName}_* → ask；但 hub 不可用，无法校验只读放行白名单（盲区）`,
            fix: '恢复 hub 后重新运行 hunyi doctor / hunyi setup opencode',
          },
        }
      : {
          status: 'missing',
          check: {
            id: 'opencode-gate',
            title: 'OpenCode 写门禁',
            status: 'warn',
            message: `OpenCode 写门禁 permissions 未配置（缺少 ${serverName}_* → ask）`,
            fix: '启动 hub 后运行 hunyi setup opencode 配置写门禁',
          },
        }
  }

  const expected = buildOpenCodeGateRules(options.readOnlyTools, { serverName })
  const tail = permissions.slice(-expected.length)
  const tailMatches = rulesArrayEqual(tail, expected)
  const managedState = readGateState(dshHome)
  const previousManagedRules = Array.isArray(managedState?.managedRules) ? managedState.managedRules : []
  // 冲突检测独立于尾部是否匹配：找出尾部旧受管门禁块（broad ask + 只读 allow 后缀）之前
  // 是否还有用户手写的 mempalace_* 规则，它们可能覆盖受管门禁。
  let conflictPrefix = permissions
  if (tailMatches) {
    conflictPrefix = permissions.slice(0, -expected.length)
  } else {
    let broadIndex = -1
    for (let i = permissions.length - 1; i >= 0; i -= 1) {
      const normalized = normalizeRule(permissions[i])
      if (normalized && normalized.action === `${serverName}_*` && normalized.effect === 'ask') {
        broadIndex = i
        break
      }
    }
    if (broadIndex >= 0) {
      const suffix = permissions.slice(broadIndex + 1)
      const suffixManaged = suffix.every((rule) => {
        const normalized = normalizeRule(rule)
        return normalized && normalized.action.startsWith(`${serverName}_`) && normalized.effect === 'allow'
      })
      if (suffixManaged) conflictPrefix = permissions.slice(0, broadIndex)
    }
  }
  const conflicts = conflictPrefix.filter((rule) => {
    if (!tailMatches && previousManagedRules.some((managed) => ruleEquals(managed, rule))) return false
    const normalized = normalizeRule(rule)
    return normalized && normalized.action.startsWith(`${serverName}_`)
  })
  if (conflicts.length > 0) {
    return {
      status: 'conflict',
      rules: expected,
      conflicts,
      check: {
        id: 'opencode-gate',
        title: 'OpenCode 写门禁',
        status: 'warn',
        message: `OpenCode 写门禁存在冲突：受管规则之前已有 ${conflicts.length} 条 ${serverName}_* 规则（${conflicts.map((rule) => `${rule.action}→${rule.effect}`).join('、')}），可能覆盖只读放行/确认规则`,
        fix: '检查并手工合并/移走冲突规则后重新运行 hunyi setup opencode；不要同时在前面保留 mempalace_* allow/ask 规则',
      },
    }
  }
  if (tailMatches) {
    const storedFingerprint = typeof managedState?.policyFingerprint === 'string'
      ? managedState.policyFingerprint
      : null
    const currentFingerprint = typeof options.policyFingerprint === 'string'
      ? options.policyFingerprint
      : null
    if (storedFingerprint && currentFingerprint && storedFingerprint !== currentFingerprint) {
      return {
        status: 'stale',
        rules: expected,
        check: {
          id: 'opencode-gate',
          title: 'OpenCode 写门禁',
          status: 'warn',
          message: `OpenCode 写门禁策略已过期：本地记录指纹 ${storedFingerprint} 与当前 hub 工具策略 ${currentFingerprint} 不一致（工具清单/只读分类已变化）`,
          fix: '重新运行 hunyi setup opencode 预览并更新静态权限规则；确认工具清单变化符合预期',
        },
      }
    }
    return {
      status: 'active',
      rules: expected,
      check: {
        id: 'opencode-gate',
        title: 'OpenCode 写门禁',
        status: 'ok',
        message: `permissions 写门禁已配置：${serverName}_* → ask；${expected.length - 1} 个只读工具 → allow（来自 hub 工具注解与静态写工具保护）；审计通过本地会话库按需导入（非实时）`,
      },
    }
  }

  const hasAnyMempalaceRule = permissions.some((rule) => {
    const normalized = normalizeRule(rule)
    return normalized && normalized.action.startsWith(`${serverName}_`)
  })
  if (!hasAnyMempalaceRule) {
    return {
      status: 'missing',
      check: {
        id: 'opencode-gate',
        title: 'OpenCode 写门禁',
        status: 'warn',
        message: `OpenCode 写门禁 permissions 未配置（缺少 ${serverName}_* → ask 与只读 allow）`,
        fix: '运行 hunyi setup opencode 配置写门禁',
      },
    }
  }
  return {
    status: 'drifted',
    check: {
      id: 'opencode-gate',
      title: 'OpenCode 写门禁',
      status: 'warn',
      message: 'OpenCode 写门禁 permissions 与当前 hub 工具清单不一致（可能工具清单更新或已有规则覆盖）',
      fix: '运行 hunyi setup opencode 更新写门禁规则；确认没有手工改动 mempalace_* 权限',
    },
  }
}

/**
 * 只读检查 OpenCode 适配状态，供 doctor 使用。
 */
export function inspectOpenCodeAdapter(options = {}) {
  const env = options.env || process.env
  const paths = options.paths || opencodePaths(env)
  const dshHome = options.dshHome || resolveDshHome(env)
  const serverName = options.serverName || OPENCODE_SERVER_NAME
  const expectedMcpUrl = options.mcpUrl || hubUrls(env, options.hubUrl).mcpUrl
  const mcp = checkOpenCodeMcp(env, { paths, expectedMcpUrl })
  const gate = inspectOpenCodeGate({
    env,
    paths,
    dshHome,
    serverName,
    ...(options.readOnlyTools !== undefined ? { readOnlyTools: options.readOnlyTools } : {}),
    ...(options.policyFingerprint !== undefined ? { policyFingerprint: options.policyFingerprint } : {}),
  })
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
      message: `OpenCode 托管块未安装（${paths.agents}）`,
      fix: '运行 hunyi setup opencode 预览并安装托管块与写门禁',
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
  } else if (gate.status === 'active') {
    status = 'active'
    const command = inspectOpenCodeCommand(paths)
    check = {
      id: 'opencode-adapter',
      title: 'OpenCode 适配器',
      status: 'ok',
      message: `托管块已安装且与当前指针一致；MemPalace MCP 已配置（${mcp.url}）；写门禁 permissions 已配置；斜杠命令 ${command.status === 'managed' ? '已安装' : '未安装'}；审计通过本地会话库按需导入（非实时）`,
    }
  } else if (gate.status === 'missing' || gate.status === 'drifted' || gate.status === 'unknown' || gate.status === 'conflict' || gate.status === 'stale') {
    status = 'partial'
    check = {
      id: 'opencode-adapter',
      title: 'OpenCode 适配器',
      status: 'warn',
      message: `托管块与 MCP 已就绪，但 OpenCode 写门禁未生效：${gate.check.message}`,
      fix: gate.check.fix || '运行 hunyi setup opencode 更新写门禁',
    }
  } else {
    status = 'partial'
    check = {
      id: 'opencode-adapter',
      title: 'OpenCode 适配器',
      status: 'warn',
      message: `OpenCode 写门禁状态异常：${gate.check.message}`,
      fix: gate.check.fix,
    }
  }

  const command = inspectOpenCodeCommand(paths)
  let commandCheck = null
  if (command.exists || status === 'active' || status === 'partial' || status === 'drifted') {
    if (command.status === 'managed') {
      commandCheck = {
        id: 'opencode-command',
        title: 'OpenCode 斜杠命令',
        status: 'ok',
        message: `/hunyi 斜杠命令已安装：${command.file}`,
      }
    } else if (command.status === 'unmanaged') {
      commandCheck = {
        id: 'opencode-command',
        title: 'OpenCode 斜杠命令',
        status: 'warn',
        message: `存在非托管文件：${command.file}；不会自动覆盖（盲区）`,
        fix: '如需使用浑仪托管的 /hunyi 命令，先合并或移走该文件再运行 hunyi setup opencode',
      }
    } else {
      commandCheck = {
        id: 'opencode-command',
        title: 'OpenCode 斜杠命令',
        status: 'warn',
        message: command.status === 'drifted'
          ? `OpenCode 斜杠命令与当前模板不一致：${command.file}`
          : `OpenCode 斜杠命令未安装：${command.file || '未配置'}`,
        fix: '运行 hunyi setup opencode 安装/更新 /hunyi 斜杠命令',
      }
    }
  }

  return {
    paths,
    mcp,
    agentsExists,
    block,
    matchesCurrent,
    gate,
    gateCheck: gate.check,
    command,
    commandCheck,
    status,
    check,
  }
}

function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}

function writeBackup(dshHome, target, content, now) {
  const dir = path.join(dshHome, 'hunyi', 'state', 'backups', 'opencode')
  const backup = uniqueBackupPath(dir, `${path.basename(target)}.${timestampForFile(now)}`, '.bak')
  writePrivateFile(backup, content)
  return backup
}

function atomicWrite(file, content, mode) {
  return atomicWriteFile(file, content, { mode })
}

/**
 * hunyi setup opencode：预览 → 确认 → 备份 → 写入/移除 AGENTS.md 托管块 + opencode.json 写门禁 → 读回校验。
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

  const targetExisted = existsSync(target)
  const existing = targetExisted ? readFileSync(target, 'utf8') : ''
  const blockPlan = remove ? removeManagedBlock(existing) : applyManagedBlock(existing, pointerText)
  if (!blockPlan.ok) throw new AdapterError(blockPlan.error)

  let readOnlyTools = options.readOnlyTools
  let policyFingerprint = typeof options.policyFingerprint === 'string' ? options.policyFingerprint : null
  let policySource = 'explicit'
  const hubPolicyOptions = {
    env,
    hubUrl: options.hubUrl,
    fetchImpl: options.hubFetchImpl || options.fetchImpl,
    hubTimeoutMs: options.hubTimeoutMs,
    ...(options.hubPolicyPrefix ? { prefix: options.hubPolicyPrefix } : {}),
  }
  if (!remove && (!Array.isArray(readOnlyTools) || options.hubFetchImpl || options.revalidatePolicy === true)) {
    const policy = await fetchHubToolPolicy(hubPolicyOptions)
    readOnlyTools = policy.readOnlyTools
    policyFingerprint = policy.fingerprint
    policySource = 'hub'
  }

  const expectedMcpUrl = options.expectedMcpUrl || hubUrls(env, options.hubUrl).mcpUrl
  const gatePlan = planOpenCodeGateConfig({
    env,
    paths,
    dshHome,
    readOnlyTools,
    remove,
    expectedMcpUrl,
    serverName: options.serverName || OPENCODE_SERVER_NAME,
  })
  if (!gatePlan.ok) throw new AdapterError(gatePlan.error)
  const gateExisted = existsSync(gatePlan.file)
  const commandPlan = planOpenCodeCommand({ paths, remove })
  if (!commandPlan.ok) throw new AdapterError(commandPlan.error)
  if (!remove) {
    const gateState = inspectOpenCodeGate({
      env,
      paths,
      dshHome,
      serverName: options.serverName || OPENCODE_SERVER_NAME,
      readOnlyTools,
    })
    if (gateState.status === 'conflict') {
      throw new AdapterError(
        `${gateState.check.message}。请先在 ${gatePlan.file} 手工合并/移走冲突的 ${options.serverName || OPENCODE_SERVER_NAME}_* 规则，再重新运行 hunyi setup opencode`,
      )
    }
  }
  const commandSnapshot = existsSync(commandPlan.file) ? readFileSync(commandPlan.file, 'utf8') : null

  const changed = Boolean(blockPlan.changed || gatePlan.changed || commandPlan.changed)
  if (!changed) {
    stdout.write(`OpenCode 适配：${target}\n`)
    stdout.write(`OpenCode 配置：${gatePlan.file}\n`)
    stdout.write('托管块、MCP、写门禁与斜杠命令均已是最新，无需修改。\n')
    const inspected = inspectManagedBlock(existing)
    stdout.write(`目录中指针行数：${inspected.inner ? inspected.inner.split(/\r?\n/).length : 0}（要求 ≤5）\n`)
    if (!remove) {
      stdout.write(`写门禁规则：mempalace_* → ask；只读放行 ${gatePlan.readOnlyCount} 个（来自 hub readOnlyHint）\n`)
      stdout.write(`斜杠命令：${commandPlan.file}（${commandPlan.action}）\n`)
    } else if (commandPlan.warning) {
      stdout.write(`${commandPlan.warning}\n`)
    }
    return { ok: true, code: 0, action: 'unchanged', changed: false, target, configFile: gatePlan.file, commandFile: commandPlan.file, commandAction: commandPlan.action }
  }

  stdout.write(`OpenCode 适配目标：${target}\n`)
  if (blockPlan.changed) {
    stdout.write(`托管块操作：${remove ? '移除托管块' : blockPlan.action === 'append' ? '追加托管块' : '更新托管块'}\n`)
    stdout.write('仅修改托管块区间，不覆盖文件中的其他内容。\n')
    if (!remove) {
      const block = renderManagedBlock(pointerText)
      stdout.write(`\n将写入的托管块（指针 ${pointerText.split(/\r?\n/).length} 行，≤5 行）：\n`)
      stdout.write(`${block}\n`)
    }
  } else {
    stdout.write('托管块：已是最新，无需修改。\n')
  }

  if (gatePlan.changed) {
    stdout.write(`\nOpenCode 配置：${gatePlan.file}\n`)
    if (remove) {
      if (gatePlan.permissionsChanged) {
        stdout.write('写门禁操作：移除 hunyi 管理的 permissions 规则（保留其他用户规则）。\n')
      }
      if (gatePlan.removedMcpServer) {
        stdout.write('MemPalace MCP：移除由 hunyi 添加的 mcp.servers.mempalace。\n')
      }
    } else {
      if (gatePlan.mcpChanged) {
        stdout.write(`MemPalace MCP：${gatePlan.addedMcpServer ? '新增' : '更新'} mcp.servers.mempalace → remote ${expectedMcpUrl}\n`)
      }
      if (gatePlan.permissionsChanged) {
        stdout.write('写门禁操作：在 permissions 数组末尾写入受管规则（保留其他配置与已有规则）：\n')
        stdout.write(`  - mempalace_* → ask（拦截所有 MemPalace MCP 工具）\n`)
        stdout.write(`  - ${gatePlan.readOnlyCount} 个读取工具 → allow（来自 hub readOnlyHint）\n`)
      }
      stdout.write('  写入前备份原配置；不改动模型、密钥等其他字段。\n')
    }
  } else {
    stdout.write(`OpenCode 写门禁：已是最新（只读放行 ${gatePlan.readOnlyCount} 个）。\n`)
  }

  if (commandPlan.changed) {
    stdout.write(`斜杠命令：${commandPlan.action === 'add' ? '新增' : commandPlan.action === 'remove' ? '移除' : '更新'} ${commandPlan.file}\n`)
    stdout.write('  /hunyi 命令模板只做入口路由，规则正文仍在 MemPalace；文件带 hunyi:managed 标记。\n')
  } else if (commandPlan.warning) {
    stdout.write(`斜杠命令：${commandPlan.warning}\n`)
  } else {
    stdout.write(`斜杠命令：已是最新（${commandPlan.file}）。\n`)
  }

  const mcp = checkOpenCodeMcp(env, { paths, expectedMcpUrl })
  if (!remove && !gatePlan.mcpChanged) {
    stdout.write(
      mcp.configured
        ? `MemPalace MCP 已配置：${mcp.url}\n`
        : `提示：MemPalace MCP 尚未正确配置（${mcp.error}）；请确保 ${mcp.file} 配置了 ${mcp.expectedUrl}\n`,
    )
  }

  if (dryRun) {
    stdout.write('\n[dry-run] 未修改任何文件。\n')
    return {
      ok: true,
      code: 0,
      dryRun: true,
      action: nextActionLabel(blockPlan, gatePlan, commandPlan, remove),
      changed: false,
      target,
      configFile: gatePlan.file,
      commandFile: commandPlan.file,
    }
  }
  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || process.stdout,
    }))
    const accepted = await confirm('\n确认写入以上 OpenCode 托管块/写门禁变更？[y/N] ')
    if (!accepted) {
      stdout.write('未确认，已取消；没有修改任何文件。\n')
      return {
        ok: false,
        code: 1,
        cancelled: true,
        action: blockPlan.action,
        changed: false,
        target,
        configFile: gatePlan.file,
        commandFile: commandPlan.file,
      }
    }
  }

  const currentTargetExists = existsSync(target)
  if (currentTargetExists !== targetExisted || (targetExisted && readFileSync(target, 'utf8') !== existing)) {
    throw new AdapterError(`${target} 在确认期间被其他进程修改，已中止写入；请重新运行 hunyi setup opencode`)
  }
  const currentGateExists = existsSync(gatePlan.file)
  if (currentGateExists !== gateExisted || (gateExisted && readFileSync(gatePlan.file, 'utf8') !== gatePlan.raw)) {
    throw new AdapterError(`${gatePlan.file} 在确认期间被其他进程修改，已中止写入；请重新运行 hunyi setup opencode`)
  }
  const currentCommand = existsSync(commandPlan.file) ? readFileSync(commandPlan.file, 'utf8') : null
  if (currentCommand !== commandSnapshot) {
    throw new AdapterError(`${commandPlan.file} 在确认期间被其他进程修改，已中止写入；请重新运行 hunyi setup opencode`)
  }
  // 确认后、写入前重新读取 hub 工具策略并校验指纹；变化则拒绝写入旧权限快照。
  if (!remove && policySource === 'hub') {
    const latestPolicy = await fetchHubToolPolicy(hubPolicyOptions)
    if (policyFingerprint && latestPolicy.fingerprint !== policyFingerprint) {
      throw new AdapterError(
        `hub 工具策略在确认期间发生变化（指纹 ${policyFingerprint} → ${latestPolicy.fingerprint}），已中止写入旧权限；请重新运行 hunyi setup opencode 预览并确认`,
      )
    }
  }

  const backups = []
  const appliedSteps = []
  let commandRemoved = false
  try {
    let mode
    if (blockPlan.changed) {
      if (existsSync(target)) {
        mode = statSync(target).mode
        backups.push(writeBackup(dshHome, target, existing, now))
      }
      atomicWrite(target, blockPlan.content, mode)
      appliedSteps.push('agents-block')
    }
    if (gatePlan.changed) {
      const previousState = readGateState(dshHome)
      const configMode = existsSync(gatePlan.file) ? statSync(gatePlan.file).mode : undefined
      backups.push(writeBackup(dshHome, gatePlan.file, gatePlan.raw, now))
      atomicWrite(gatePlan.file, gatePlan.nextContent, configMode)
      writeGateState(dshHome, {
        configFile: gatePlan.file,
        serverName: options.serverName || OPENCODE_SERVER_NAME,
        managedRules: gatePlan.rules,
        addedMcpServer: remove
          ? false
          : Boolean(gatePlan.addedMcpServer || previousState?.addedMcpServer),
        hadPermissionsField: gatePlan.hadPermissionsField,
        policyFingerprint: remove ? null : policyFingerprint,
        updatedAt: now.toISOString(),
      })
      appliedSteps.push('gate-config')
    }
    if (commandPlan.changed) {
      const commandExists = existsSync(commandPlan.file)
      const commandMode = commandExists ? statSync(commandPlan.file).mode : undefined
      if (commandExists) backups.push(writeBackup(dshHome, commandPlan.file, readFileSync(commandPlan.file, 'utf8'), now))
      if (remove) {
        unlinkSync(commandPlan.file)
        commandRemoved = true
      } else {
        atomicWrite(commandPlan.file, commandPlan.content, commandMode)
      }
      appliedSteps.push('command')
    }

    // 读回校验
    const readbackAgents = existsSync(target) ? readFileSync(target, 'utf8') : ''
    const checkedBlock = inspectManagedBlock(readbackAgents)
    if (remove) {
      if (checkedBlock.status !== 'absent') throw new AdapterError('移除后读回校验失败：AGENTS.md 托管块仍存在')
    } else if (
      checkedBlock.status !== 'valid' ||
      normalizeBlockText(checkedBlock.text) !== normalizeBlockText(renderManagedBlock(pointerText))
    ) {
      throw new AdapterError('写入后读回校验失败：AGENTS.md 托管块内容不一致')
    }

    const readbackCommand = inspectOpenCodeCommand(paths)
    if (commandRemoved) {
      if (readbackCommand.status !== 'absent') throw new AdapterError('移除后读回校验失败：OpenCode 斜杠命令文件仍存在')
    } else if (commandPlan.changed && commandPlan.action !== 'skip-unmanaged') {
      if (readbackCommand.status !== 'managed') throw new AdapterError('写入后读回校验失败：OpenCode 斜杠命令文件内容不一致')
    }

    const readbackConfig = parseJsonc(readFileSync(gatePlan.file, 'utf8'))
    const readbackPermissions = Array.isArray(readbackConfig.permissions) ? readbackConfig.permissions : []
    if (remove) {
      const stillManaged = gatePlan.previousManaged.some((managed) =>
        readbackPermissions.some((rule) => ruleEquals(rule, managed)),
      )
      if (stillManaged) throw new AdapterError('移除后读回校验失败：仍有 hunyi 管理的 permissions 规则')
      if (gatePlan.removedMcpServer && readbackConfig.mcp?.servers?.mempalace) {
        throw new AdapterError('移除后读回校验失败：mcp.servers.mempalace 仍存在')
      }
    } else {
      if (!rulesArrayEqual(readbackPermissions.slice(-gatePlan.rules.length), gatePlan.rules)) {
        throw new AdapterError('写入后读回校验失败：opencode.json 写门禁规则不一致')
      }
      const readbackMcp = readbackConfig.mcp?.servers?.mempalace
      if (!readbackMcp || readbackMcp.type !== 'remote' || readbackMcp.url.replace(/\/+$/, '') !== expectedMcpUrl.replace(/\/+$/, '')) {
        throw new AdapterError('写入后读回校验失败：opencode.json MemPalace MCP 配置不一致')
      }
    }
  } catch (error) {
    const failedReceipt = writeReceipt(
      dshHome,
      'opencode-setup-failed',
      {
        kind: 'opencode-setup',
        status: 'failed',
        action: remove ? 'remove' : 'apply',
        target,
        configFile: gatePlan.file,
        commandFile: commandPlan.file,
        error: error?.message || String(error),
        appliedSteps,
        backups,
      },
      { now },
    )
    const backupNote = backups.length > 0
      ? `；已完成的步骤：${appliedSteps.join('、') || '无'}；备份：${backups.join('、')}；失败回执：${failedReceipt || '写入失败'}`
      : ''
    throw new AdapterError(`${error?.message || String(error)}${backupNote}`)
  }

  const action = nextActionLabel(blockPlan, gatePlan, commandPlan, remove)
  const receipt = writeReceipt(
    dshHome,
    'opencode-setup',
    {
      kind: 'opencode-setup',
      action,
      target,
      configFile: gatePlan.file,
      commandFile: commandPlan.file,
      commandAction: commandPlan.action,
      commandChanged: commandPlan.changed,
      backups,
      pointerLines: pointerText.split(/\r?\n/).length,
      gateChanged: gatePlan.permissionsChanged,
      mcpChanged: gatePlan.mcpChanged,
      addedMcpServer: gatePlan.addedMcpServer,
      removedMcpServer: gatePlan.removedMcpServer,
      gateRulesCount: remove ? 0 : gatePlan.rules.length,
      readOnlyAllowCount: remove ? 0 : gatePlan.readOnlyCount,
      policyFingerprint: remove ? null : policyFingerprint,
      mcpConfigured: remove ? mcp.configured : true,
      jsonc: gatePlan.isJsonc || false,
    },
    { now },
  )
  stdout.write(`\n完成：${target}${gatePlan.changed ? ' 与 ' + gatePlan.file : ''}${commandPlan.changed ? ' 与 ' + commandPlan.file : ''} 已读回校验。\n`)
  for (const backup of backups) stdout.write(`备份：${backup}\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  return {
    ok: true,
    code: 0,
    action,
    changed: true,
    blockChanged: blockPlan.changed,
    gateChanged: gatePlan.permissionsChanged || gatePlan.mcpChanged,
    mcpChanged: gatePlan.mcpChanged,
    commandChanged: commandPlan.changed,
    commandAction: commandPlan.action,
    commandFile: commandPlan.file,
    target,
    configFile: gatePlan.file,
    policyFingerprint: remove ? null : policyFingerprint,
    backups,
    backup: backups[0] || null,
    receipt,
  }
}

function nextActionLabel(blockPlan, gatePlan, commandPlan, remove) {
  if (remove) {
    return gatePlan.changed || blockPlan.changed || commandPlan?.changed ? 'remove' : 'unchanged'
  }
  if (!blockPlan.changed && !gatePlan.changed && !commandPlan?.changed) return 'unchanged'
  const parts = []
  if (blockPlan.changed) parts.push(blockPlan.action)
  if (gatePlan.mcpChanged) parts.push(gatePlan.removedMcpServer ? 'mcp-remove' : gatePlan.addedMcpServer ? 'mcp-add' : 'mcp-update')
  if (gatePlan.permissionsChanged) parts.push('gate')
  if (commandPlan?.changed) parts.push('command')
  return parts.length > 0 ? parts.join('+') : 'unchanged'
}
