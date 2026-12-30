/**
 * OpenCode 薄适配：
 * 1. 仅在 AGENTS.md 中维护带标记的托管块（≤5 行入口指针）；
 * 2. 在 opencode.json 的 permissions 中追加受管写门禁规则：
 *    mempalace_* → ask，hub 标记 readOnlyHint 的工具 → allow（规则由 setup opencode 管理）。
 * 3. 只读检查 opencode.json(c) 是否配置了本机 MemPalace remote MCP。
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
import { checkHubHealth, createHubClient } from './hub.js'
import { writeReceipt } from './init.js'
import { hunyiStateDir, hubUrls, resolveDshHome } from './paths.js'

export const BEGIN_MARKER = '<!-- hunyi:begin -->'
export const END_MARKER = '<!-- hunyi:end -->'
export const OPENCODE_SERVER_NAME = 'mempalace'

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

function resolveConfigFile(paths) {
  if (existsSync(paths.configJson)) return paths.configJson
  if (existsSync(paths.configJsonc)) return paths.configJsonc
  return paths.configJson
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
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  return file
}

/**
 * 读取 hub 的实际工具清单并取 readOnlyHint 为 true 的工具名。
 */
export async function fetchReadOnlyToolNames(options = {}) {
  const env = options.env || process.env
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const { mcpUrl, healthUrl } = hubUrls(env, options.hubUrl)
  const timeoutMs = options.hubTimeoutMs ?? 3000
  const health = await checkHubHealth({ healthUrl, timeoutMs, fetchImpl })
  if (!health.ok) {
    throw new AdapterError(`MemPalace hub 不可用，无法生成 OpenCode 写门禁白名单（${healthUrl}）：${health.error}`)
  }
  try {
    const client = createHubClient({ mcpUrl, healthUrl, timeoutMs: Math.max(timeoutMs, 10000), fetchImpl })
    const tools = await client.listTools()
    return tools
      .filter((tool) => tool && tool.annotations?.readOnlyHint === true && typeof tool.name === 'string')
      .map((tool) => tool.name)
  } catch (error) {
    throw new AdapterError(`读取 hub 工具清单失败，无法生成 OpenCode 写门禁：${error?.message || String(error)}`)
  }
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
  try {
    config = JSON.parse(raw)
  } catch {
    return {
      ok: false,
      error: `${path.basename(configFile)} 不是纯 JSON（可能含注释）；为避免破坏注释和敏感配置，不自动改写 permissions。请手动添加写门禁规则或改用 opencode.json`,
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
  return {
    ok: true,
    file: configFile,
    config,
    nextConfig,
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
  if (rulesArrayEqual(tail, expected)) {
    return {
      status: 'active',
      rules: expected,
      check: {
        id: 'opencode-gate',
        title: 'OpenCode 写门禁',
        status: 'ok',
        message: `permissions 写门禁已配置：${serverName}_* → ask；${expected.length - 1} 个只读工具 → allow（来自 hub readOnlyHint）；audit 暂无`,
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
    check = {
      id: 'opencode-adapter',
      title: 'OpenCode 适配器',
      status: 'ok',
      message: `托管块已安装且与当前指针一致；MemPalace MCP 已配置（${mcp.url}）；写门禁 permissions 已配置；audit 暂无`,
    }
  } else if (gate.status === 'missing' || gate.status === 'drifted' || gate.status === 'unknown') {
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

  return {
    paths,
    mcp,
    agentsExists,
    block,
    matchesCurrent,
    gate,
    gateCheck: gate.check,
    status,
    check,
  }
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

  const existing = existsSync(target) ? readFileSync(target, 'utf8') : ''
  const blockPlan = remove ? removeManagedBlock(existing) : applyManagedBlock(existing, pointerText)
  if (!blockPlan.ok) throw new AdapterError(blockPlan.error)

  let readOnlyTools = options.readOnlyTools
  if (!remove && !Array.isArray(readOnlyTools)) {
    readOnlyTools = await fetchReadOnlyToolNames({
      env,
      hubUrl: options.hubUrl,
      fetchImpl: options.fetchImpl,
      hubTimeoutMs: options.hubTimeoutMs,
    })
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

  const changed = Boolean(blockPlan.changed || gatePlan.changed)
  if (!changed) {
    stdout.write(`OpenCode 适配：${target}\n`)
    stdout.write(`OpenCode 配置：${gatePlan.file}\n`)
    stdout.write('托管块、MCP 与写门禁均已是最新，无需修改。\n')
    const inspected = inspectManagedBlock(existing)
    stdout.write(`目录中指针行数：${inspected.inner ? inspected.inner.split(/\r?\n/).length : 0}（要求 ≤5）\n`)
    if (!remove) {
      stdout.write(`写门禁规则：mempalace_* → ask；只读放行 ${gatePlan.readOnlyCount} 个（来自 hub readOnlyHint）\n`)
    }
    return { ok: true, code: 0, action: 'unchanged', changed: false, target, configFile: gatePlan.file }
  }

  stdout.write(`OpenCode 适配目标：${target}\n`)
  if (blockPlan.changed) {
    stdout.write(`托管块操作：${remove ? '移除托管块' : blockPlan.action === 'append' ? '追加托管块' : '更新托管块'}\n`)
    stdout.write('仅修改托管块区间，不覆盖文件中的其他内容。\n')
    if (!remove) {
      const block = renderManagedBlock(pointerText)
      stdout.write('\n将写入的托管块（指针 4 行，≤5 行）：\n')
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
      action: blockPlan.action,
      changed: false,
      target,
      configFile: gatePlan.file,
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
      }
    }
  }

  const backups = []
  let mode
  if (blockPlan.changed) {
    if (existsSync(target)) {
      mode = statSync(target).mode
      backups.push(writeBackup(dshHome, target, existing, now))
    }
    atomicWrite(target, blockPlan.content, mode)
  }
  if (gatePlan.changed) {
    const previousState = readGateState(dshHome)
    const configMode = existsSync(gatePlan.file) ? statSync(gatePlan.file).mode : undefined
    backups.push(writeBackup(dshHome, gatePlan.file, gatePlan.raw, now))
    atomicWrite(gatePlan.file, `${JSON.stringify(gatePlan.nextConfig, null, 2)}\n`, configMode)
    writeGateState(dshHome, {
      configFile: gatePlan.file,
      serverName: options.serverName || OPENCODE_SERVER_NAME,
      managedRules: gatePlan.rules,
      addedMcpServer: remove
        ? false
        : Boolean(gatePlan.addedMcpServer || previousState?.addedMcpServer),
      hadPermissionsField: gatePlan.hadPermissionsField,
      updatedAt: now.toISOString(),
    })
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

  const receipt = writeReceipt(
    dshHome,
    'opencode-setup',
    {
      kind: 'opencode-setup',
      action: nextActionLabel(blockPlan, gatePlan, remove),
      target,
      configFile: gatePlan.file,
      backups,
      pointerLines: pointerText.split(/\r?\n/).length,
      gateChanged: gatePlan.permissionsChanged,
      mcpChanged: gatePlan.mcpChanged,
      addedMcpServer: gatePlan.addedMcpServer,
      removedMcpServer: gatePlan.removedMcpServer,
      gateRulesCount: remove ? 0 : gatePlan.rules.length,
      readOnlyAllowCount: remove ? 0 : gatePlan.readOnlyCount,
      mcpConfigured: remove ? mcp.configured : true,
    },
    { now },
  )
  stdout.write(`\n完成：${target}${gatePlan.changed ? ' 与 ' + gatePlan.file : ''} 已读回校验。\n`)
  for (const backup of backups) stdout.write(`备份：${backup}\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  return {
    ok: true,
    code: 0,
    action: nextActionLabel(blockPlan, gatePlan, remove),
    changed: true,
    blockChanged: blockPlan.changed,
    gateChanged: gatePlan.permissionsChanged || gatePlan.mcpChanged,
    mcpChanged: gatePlan.mcpChanged,
    target,
    configFile: gatePlan.file,
    backups,
    backup: backups[0] || null,
    receipt,
  }
}

function nextActionLabel(blockPlan, gatePlan, remove) {
  if (remove) return gatePlan.changed || blockPlan.changed ? 'remove' : 'unchanged'
  if (!blockPlan.changed && !gatePlan.changed) return 'unchanged'
  const parts = []
  if (blockPlan.changed) parts.push(blockPlan.action)
  if (gatePlan.mcpChanged) parts.push(gatePlan.removedMcpServer ? 'mcp-remove' : gatePlan.addedMcpServer ? 'mcp-add' : 'mcp-update')
  if (gatePlan.permissionsChanged) parts.push('gate')
  return parts.length > 0 ? parts.join('+') : 'unchanged'
}
