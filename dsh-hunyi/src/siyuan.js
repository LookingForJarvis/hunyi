/**
 * 思源智能体（SiYuan AI）薄适配：
 * 1. 托管块：在 workspace/data/ai/AGENTS.md 中维护 ≤5 行入口指针；
 * 2. MCP：通过思源内核 API 在 ai.mcp.servers 中登记 MemPalace HTTP MCP；
 * 3. 写门禁：通过思源内核 ai.agent.approvalPolicy 为该 MCP 服务设置
 *    只读工具 allow、其余工具 confirm（程序级确认，覆盖写入/删除等）。
 * 所有配置变更前备份、预览并确认；通过 API 写入，避免与运行中的思源内核竞争覆盖 conf.json。
 */
import {
  existsSync,
  readFileSync,
  statSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  AdapterError,
  BEGIN_MARKER,
  END_MARKER,
  applyManagedBlock,
  normalizeBlockText,
  renderManagedBlock,
  removeManagedBlock,
  inspectManagedBlock,
} from './adapters.js'
import { confirmAction } from './confirm.js'
import { POINTER_TEXT } from './config.js'
import { atomicWriteFile, uniqueBackupPath, writePrivateFile } from './fs-util.js'
import { writeReceipt } from './init.js'
import { hunyiStateDir, hubUrls, resolveDshHome } from './paths.js'

export const SIYUAN_SERVER_NAME = 'mempalace'

function homeDir(env = process.env) {
  const value = env.HOME && String(env.HOME).trim()
  if (value) return path.resolve(value)
  return os.homedir()
}

function readJson(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function siyuanPaths(env = process.env) {
  const home = homeDir(env)
  const configDir = env.SIYUAN_CONFIG_DIR
    ? path.resolve(env.SIYUAN_CONFIG_DIR)
    : path.join(home, '.config', 'siyuan')
  const workspaceFile = path.join(configDir, 'workspace.json')
  let workspace = env.SIYUAN_WORKSPACE ? path.resolve(env.SIYUAN_WORKSPACE) : null
  if (!workspace) {
    const list = readJson(workspaceFile)
    if (Array.isArray(list) && typeof list[0] === 'string' && list[0].trim()) {
      workspace = path.resolve(list[0])
    }
  }
  const portFile = path.join(configDir, 'port.json')
  const portMap = readJson(portFile)
  let ports = []
  if (env.SIYUAN_PORT) {
    ports = [Number(env.SIYUAN_PORT)]
  } else if (portMap && typeof portMap === 'object') {
    ports = [...new Set(Object.values(portMap).map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0))]
  }
  return {
    configDir,
    workspace,
    agents: workspace ? path.join(workspace, 'data', 'ai', 'AGENTS.md') : null,
    conf: workspace ? path.join(workspace, 'conf', 'conf.json') : null,
    ports,
  }
}

export function createSiyuanClient(port, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 10000
  const base = `http://127.0.0.1:${port}`

  async function post(apiPath, body = {}) {
    let response
    try {
      response = await fetchImpl(`${base}${apiPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new AdapterError(`无法连接思源内核（${base}${apiPath}）：${error?.message || String(error)}`)
    }
    let payload
    try {
      payload = await response.json()
    } catch (error) {
      throw new AdapterError(`思源内核返回无法解析的响应（${apiPath}）：${error?.message || String(error)}`)
    }
    if (!payload || payload.code !== 0) {
      throw new AdapterError(`思源接口失败（${apiPath}）：${payload?.msg || `code=${payload?.code}`}`)
    }
    return payload.data
  }

  return {
    port,
    base,
    post,
    async getConf() {
      const data = await post('/api/system/getConf', {})
      return data?.conf || null
    },
    async patch(payload) {
      return post('/api/setting/patch', payload)
    },
    async listCapabilities() {
      const data = await post('/api/ai/lsCapabilities', {})
      return Array.isArray(data) ? data : []
    },
  }
}

export async function findSiyuanKernel(options = {}) {
  const env = options.env || process.env
  const paths = options.paths || siyuanPaths(env)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const ports = paths.ports.length > 0 ? paths.ports : []
  if (ports.length === 0) {
    throw new AdapterError('未找到思源内核端口（~/.config/siyuan/port.json 为空）；请先启动思源')
  }
  let lastError = null
  for (const port of ports) {
    try {
      const client = createSiyuanClient(port, { fetchImpl, timeoutMs: options.timeoutMs ?? 2500 })
      const conf = await client.getConf()
      if (!conf) continue
      const workspace = conf?.system?.workspaceDir
      if (paths.workspace && workspace && path.resolve(workspace) !== path.resolve(paths.workspace)) {
        // 端口与当前 workspace 不匹配时继续尝试其他端口
        lastError = new AdapterError(`思源内核端口 ${port} 对应其他工作空间`)
        continue
      }
      return { port, client, conf }
    } catch (error) {
      lastError = error
    }
  }
  throw new AdapterError(
    `无法连接思源内核（端口：${ports.join(', ')}）：${lastError?.message || '无可用的思源内核'}。请先启动思源桌面端。`,
  )
}

function buildDesiredServer(existing, expectedUrl) {
  if (existing) {
    return {
      ...existing,
      name: SIYUAN_SERVER_NAME,
      enabled: true,
      type: 'http',
      url: expectedUrl,
      trustToolAnnotations: false,
      ...(existing.timeout === undefined ? { timeout: 30 } : {}),
      ...(existing.headers === undefined ? { headers: {} } : {}),
      ...(existing.disableStandaloneSSE === undefined ? { disableStandaloneSSE: false } : {}),
      ...(existing.command === undefined ? { command: '' } : {}),
      ...(existing.args === undefined ? { args: [] } : {}),
      ...(existing.inheritEnv === undefined ? { inheritEnv: [] } : {}),
      ...(existing.env === undefined ? { env: {} } : {}),
    }
  }
  return {
    id: '',
    name: SIYUAN_SERVER_NAME,
    enabled: true,
    type: 'http',
    command: '',
    args: [],
    inheritEnv: [],
    env: {},
    url: expectedUrl,
    headers: {},
    timeout: 30,
    disableStandaloneSSE: false,
    trustToolAnnotations: false,
  }
}

export function planSiyuanServer(servers, expectedUrl, remove = false) {
  const list = Array.isArray(servers) ? servers : []
  const existing = list.find((server) => server?.name === SIYUAN_SERVER_NAME) || null
  if (remove) {
    if (!existing) return { servers: list, existing, changed: false, action: 'absent' }
    return {
      servers: list.filter((server) => server?.name !== SIYUAN_SERVER_NAME),
      existing,
      changed: true,
      action: 'remove',
    }
  }
  const desired = buildDesiredServer(existing, expectedUrl)
  const changed =
    !existing ||
    existing.enabled !== desired.enabled ||
    existing.type !== desired.type ||
    existing.url !== desired.url ||
    existing.trustToolAnnotations !== desired.trustToolAnnotations
  const next = existing
    ? list.map((server) => (server?.name === SIYUAN_SERVER_NAME ? desired : server))
    : [...list, desired]
  return {
    servers: next,
    existing,
    desired,
    changed,
    action: existing ? (changed ? 'update' : 'unchanged') : 'append',
  }
}

export function buildSiyuanGateOverrides(capabilities, serverId, readOnlyTools) {
  const readOnly = new Set(Array.isArray(readOnlyTools) ? readOnlyTools : [])
  const overrides = {}
  for (const capability of Array.isArray(capabilities) ? capabilities : []) {
    if (!capability || typeof capability.id !== 'string') continue
    if (capability.source !== 'mcp') continue
    if (capability.ownerId !== serverId && capability.ownerName !== SIYUAN_SERVER_NAME) continue
    const rawName = capability.id.split('/').pop()
    overrides[capability.id] = { default: readOnly.has(rawName) ? 'allow' : 'confirm' }
  }
  return overrides
}

function effectiveApproval(override) {
  if (!override || typeof override !== 'object') return null
  return typeof override.default === 'string' ? override.default : null
}

function planApprovalPolicy(currentPolicy, options = {}) {
  const current = currentPolicy && typeof currentPolicy === 'object'
    ? currentPolicy
    : { default: 'risk', overrides: {} }
  const existingOverrides = current.overrides && typeof current.overrides === 'object'
    ? { ...current.overrides }
    : {}
  const serverId = options.serverId || null
  const previousManagedKeys = new Set(Array.isArray(options.previousManagedKeys) ? options.previousManagedKeys : [])
  const newOverrides = options.overrides || {}

  const kept = {}
  const preservedManual = []
  for (const [key, value] of Object.entries(existingOverrides)) {
    if (previousManagedKeys.has(key)) continue
    // 保留用户手工配置的 MemPalace 审批覆盖；仅更新之前由 hunyi 管理的键。
    if (serverId && key.startsWith(`mcp/backend/${serverId}/`) && !previousManagedKeys.has(key)) {
      preservedManual.push(key)
    }
    kept[key] = value
  }

  let changed = false
  const nextOverrides = { ...kept }
  for (const [key, value] of Object.entries(newOverrides)) {
    // 手工覆盖优先，不被自动生成规则覆盖。
    if (preservedManual.includes(key)) continue
    const existing = existingOverrides[key]
    if (effectiveApproval(existing) !== value.default) changed = true
    nextOverrides[key] = { ...(existing && typeof existing === 'object' ? existing : {}), default: value.default }
  }
  // 被移除的受管 key 也要算作变更
  for (const key of Object.keys(existingOverrides)) {
    if (!Object.prototype.hasOwnProperty.call(nextOverrides, key)) changed = true
  }
  const nextPolicy = {
    ...current,
    default: typeof current.default === 'string' ? current.default : 'risk',
    overrides: nextOverrides,
  }
  return {
    policy: nextPolicy,
    changed,
    managedKeys: Object.keys(newOverrides).filter((key) => !preservedManual.includes(key)),
    overrideCount: Object.keys(newOverrides).filter((key) => !preservedManual.includes(key)).length,
    preservedManual,
  }
}

export async function waitForSiyuanCapabilities(client, options = {}) {
  const timeoutMs = options.timeoutMs ?? 20000
  const intervalMs = options.intervalMs ?? 500
  const deadline = Date.now() + timeoutMs
  let last = []
  while (Date.now() < deadline) {
    try {
      const caps = await client.listCapabilities()
      last = caps.filter((cap) => cap?.source === 'mcp' && (cap.ownerName === SIYUAN_SERVER_NAME || (options.serverId && cap.ownerId === options.serverId)))
      if (last.length > 0) return last
    } catch {
      // 内核可能短暂忙碌，继续轮询
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return last
}

function stateFile(dshHome) {
  return path.join(hunyiStateDir(dshHome), 'siyuan-adapter.json')
}

export function readSiyuanState(dshHome) {
  const file = stateFile(dshHome)
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeSiyuanState(dshHome, state) {
  const file = stateFile(dshHome)
  atomicWriteFile(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  return file
}

function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}

function backupFile(dshHome, target, content, now) {
  const dir = path.join(hunyiStateDir(dshHome), 'backups', 'siyuan')
  const backup = uniqueBackupPath(dir, `${path.basename(target)}.${timestampForFile(now)}`, '.bak')
  writePrivateFile(backup, content)
  return backup
}

function atomicWrite(file, content, mode) {
  return atomicWriteFile(file, content, { mode })
}

/**
 * 只读检查思源适配状态，供 doctor 使用。
 */
export function inspectSiyuanAdapter(options = {}) {
  const env = options.env || process.env
  const paths = options.paths || siyuanPaths(env)
  const dshHome = options.dshHome || resolveDshHome(env)
  const expectedMcpUrl = options.mcpUrl || hubUrls(env, options.hubUrl).mcpUrl
  const state = readSiyuanState(dshHome)

  if (!paths.workspace || !paths.agents || !existsSync(paths.workspace)) {
    return {
      paths,
      status: 'not-verified',
      check: {
        id: 'siyuan-adapter',
        title: '思源智能体适配',
        status: 'warn',
        message: '未找到思源工作空间（盲区）；思源侧边智能体尚未接入',
        fix: '安装/启动思源后运行 hunyi setup siyuan',
      },
      gateCheck: null,
      gate: { status: 'unknown' },
    }
  }

  const agentsExists = existsSync(paths.agents)
  const agents = agentsExists ? readFileSync(paths.agents, 'utf8') : ''
  const block = inspectManagedBlock(agents)
  const expectedBlock = normalizeBlockText(renderManagedBlock(POINTER_TEXT))
  const matchesCurrent = block.status === 'valid' && normalizeBlockText(block.text) === expectedBlock
  const conf = paths.conf ? readJson(paths.conf) : null
  const servers = Array.isArray(conf?.ai?.mcp?.servers) ? conf.ai.mcp.servers : []
  const server = servers.find((item) => item?.name === SIYUAN_SERVER_NAME) || null
  const serverOk = Boolean(
    server &&
    server.enabled === true &&
    server.type === 'http' &&
    typeof server.url === 'string' &&
    server.url.replace(/\/+$/, '') === expectedMcpUrl.replace(/\/+$/, ''),
  )

  let gateStatus = 'missing'
  let gateCheck = null
  const overrides = conf?.ai?.agent?.approvalPolicy?.overrides || {}
  if (!conf) {
    gateCheck = {
      id: 'siyuan-gate',
      title: '思源智能体写门禁',
      status: 'warn',
      message: `无法读取思源配置（${paths.conf || '未知路径'}）；写门禁无法确认`,
      fix: '确认思源工作空间与 conf.json 存在',
    }
  } else if (!server) {
    gateCheck = {
      id: 'siyuan-gate',
      title: '思源智能体写门禁',
      status: 'warn',
      message: '尚未在思源 ai.mcp.servers 登记 MemPalace；写门禁未配置',
      fix: '运行 hunyi setup siyuan 预览并配置',
    }
  } else if (!Array.isArray(options.readOnlyTools)) {
    const hasAny = Object.keys(overrides).some((key) => key.startsWith(`mcp/backend/${server.id}/`))
    gateStatus = hasAny ? 'unknown' : 'missing'
    gateCheck = {
      id: 'siyuan-gate',
      title: '思源智能体写门禁',
      status: 'warn',
      message: hasAny
        ? '发现 MemPalace 审批覆盖规则，但 hub 不可用，无法核对只读/写入分类（盲区）'
        : '尚未配置 MemPalace approvalPolicy 覆盖；写门禁未生效',
      fix: '恢复 hub 后重新运行 hunyi doctor / hunyi setup siyuan',
    }
  } else {
    const rawToolNames = Array.isArray(options.hubTools)
      ? options.hubTools
      : Array.from(new Set([
          ...options.readOnlyTools,
          ...Object.keys(overrides)
            .filter((key) => key.startsWith(`mcp/backend/${server.id}/`))
            .map((key) => key.split('/').pop()),
        ]))
    const expected = buildSiyuanGateOverrides(
      rawToolNames.map((rawName) => ({
        id: `mcp/backend/${server.id}/${rawName}`,
        source: 'mcp',
        ownerId: server.id,
        ownerName: SIYUAN_SERVER_NAME,
      })),
      server.id,
      options.readOnlyTools,
    )
    const expectedEntries = Object.entries(expected)
    const mismatches = expectedEntries.filter(([key, value]) => {
      const actual = effectiveApproval(overrides[key])
      return actual !== value.default
    })
    const storedFingerprint = typeof state?.policyFingerprint === 'string'
      ? state.policyFingerprint
      : null
    const currentFingerprint = typeof options.policyFingerprint === 'string'
      ? options.policyFingerprint
      : null
    if (
      mismatches.length === 0 &&
      expectedEntries.length > 0 &&
      storedFingerprint &&
      currentFingerprint &&
      storedFingerprint !== currentFingerprint
    ) {
      gateStatus = 'stale'
      gateCheck = {
        id: 'siyuan-gate',
        title: '思源智能体写门禁',
        status: 'warn',
        message: `思源 approvalPolicy 写门禁策略已过期：本地记录指纹 ${storedFingerprint} 与当前 hub 工具策略 ${currentFingerprint} 不一致（工具清单/只读分类已变化）`,
        fix: '重新运行 hunyi setup siyuan 预览并更新写门禁；确认工具清单变化符合预期',
      }
    } else if (mismatches.length === 0 && expectedEntries.length > 0) {
      const readOnlyCount = expectedEntries.filter(([, value]) => value.default === 'allow').length
      const confirmCount = expectedEntries.filter(([, value]) => value.default === 'confirm').length
      gateStatus = 'active'
      gateCheck = {
        id: 'siyuan-gate',
        title: '思源智能体写门禁',
        status: 'ok',
        message: `approvalPolicy 写门禁已配置：${confirmCount} 个工具 → confirm；${readOnlyCount} 个只读工具 → allow（来自 hub 工具注解与静态写工具保护）；审计通过本地会话目录按需导入（非实时）`,
      }
    } else {
      gateStatus = 'drifted'
      gateCheck = {
        id: 'siyuan-gate',
        title: '思源智能体写门禁',
        status: 'warn',
        message: `approvalPolicy 与当前 hub/MCP 工具清单不一致（${mismatches.length} 条缺失或漂移）`,
        fix: '运行 hunyi setup siyuan 更新写门禁；确认没有手工覆盖 MemPalace MCP 工具审批',
      }
    }
  }

  let status
  let check
  if (block.status === 'malformed') {
    status = 'malformed'
    check = {
      id: 'siyuan-adapter',
      title: '思源智能体适配',
      status: 'fail',
      message: `思源 AGENTS.md 托管块标记异常：${block.reason}`,
      fix: `修复 ${paths.agents} 中的 ${BEGIN_MARKER} / ${END_MARKER} 标记`,
    }
  } else if (block.status === 'absent') {
    status = 'not-managed'
    check = {
      id: 'siyuan-adapter',
      title: '思源智能体适配',
      status: 'warn',
      message: `思源 AGENTS.md 未安装浑仪托管块（${paths.agents}）${serverOk ? '；MCP 已配置' : ''}`,
      fix: '运行 hunyi setup siyuan 预览并安装托管块、MCP 与写门禁',
    }
  } else if (!matchesCurrent) {
    status = 'drifted'
    check = {
      id: 'siyuan-adapter',
      title: '思源智能体适配',
      status: 'warn',
      message: '思源 AGENTS.md 托管块与当前浑仪入口指针不一致',
      fix: '运行 hunyi setup siyuan 更新托管块',
    }
  } else if (!serverOk) {
    status = 'partial'
    check = {
      id: 'siyuan-adapter',
      title: '思源智能体适配',
      status: 'warn',
      message: server
        ? `思源中 mempalace MCP 配置与预期不一致（当前 type=${server.type}, url=${server.url}, enabled=${server.enabled}）`
        : '思源托管块已安装，但 ai.mcp.servers 中缺少 mempalace',
      fix: '运行 hunyi setup siyuan 更新 MCP 配置',
    }
  } else if (gateStatus === 'active') {
    status = 'active'
    check = {
      id: 'siyuan-adapter',
      title: '思源智能体适配',
      status: 'ok',
      message: `托管块已安装且与当前指针一致；MemPalace MCP 已配置（${server.url}）；写门禁 approvalPolicy 已配置；审计通过本地会话目录按需导入（非实时）`,
    }
  } else {
    status = 'partial'
    check = {
      id: 'siyuan-adapter',
      title: '思源智能体适配',
      status: 'warn',
      message: `托管块与 MCP 已就绪，但写门禁未生效：${gateCheck?.message || '未知'}`,
      fix: gateCheck?.fix || '运行 hunyi setup siyuan 更新写门禁',
    }
  }

  return {
    paths,
    agentsExists,
    block,
    matchesCurrent,
    conf,
    server,
    serverOk,
    gate: { status: gateStatus },
    gateCheck,
    state,
    status,
    check,
  }
}

/**
 * hunyi setup siyuan：预览 → 确认 → 备份 → 写入 AGENTS.md 托管块 + MCP + approvalPolicy → 读回。
 */
export async function runSetupSiyuan(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  const paths = options.paths || siyuanPaths(env)
  const dryRun = Boolean(options.dryRun)
  const yes = Boolean(options.yes)
  const remove = Boolean(options.remove)
  const now = options.now || new Date()
  const pointerText = options.pointerText || POINTER_TEXT
  const fetchImpl = options.fetchImpl || globalThis.fetch

  if (!paths.workspace || !paths.agents) {
    throw new AdapterError('未找到思源工作空间（~/.config/siyuan/workspace.json）；请先安装并启动思源')
  }

  const kernel = await findSiyuanKernel({ env, paths, fetchImpl })
  const client = kernel.client
  const conf = await client.getConf()
  const expectedMcpUrl = options.mcpUrl || hubUrls(env, options.hubUrl).mcpUrl
  const currentServers = Array.isArray(conf?.ai?.mcp?.servers) ? conf.ai.mcp.servers : []
  const previousState = readSiyuanState(dshHome)
  const existingServer = currentServers.find((server) => server?.name === SIYUAN_SERVER_NAME) || null
  const hadServerBefore = Boolean(existingServer)
  // 记录 mempalace MCP 是否由 hunyi 添加；--remove 只移除自己添加的服务。
  // 仅当旧 state 缺少 addedMcpServer 字段时才按 serverId 兼容判断，避免覆盖显式 false。
  const legacyServerIdMatch = Boolean(
    previousState &&
    previousState.addedMcpServer === undefined &&
    previousState.serverId &&
    existingServer?.id === previousState.serverId,
  )
  const serverOwned = !hadServerBefore ||
    previousState?.addedMcpServer === true ||
    legacyServerIdMatch
  let serverPlan
  if (remove) {
    serverPlan = hadServerBefore && !serverOwned
      ? { servers: currentServers, existing: existingServer, changed: false, action: 'keep-unmanaged' }
      : planSiyuanServer(currentServers, expectedMcpUrl, true)
  } else {
    serverPlan = planSiyuanServer(currentServers, expectedMcpUrl, false)
  }

  const existingAgents = existsSync(paths.agents) ? readFileSync(paths.agents, 'utf8') : ''
  const blockPlan = remove ? removeManagedBlock(existingAgents) : applyManagedBlock(existingAgents, pointerText)
  if (!blockPlan.ok) throw new AdapterError(blockPlan.error)

  let readOnlyTools = options.readOnlyTools
  let policyFingerprint = typeof options.policyFingerprint === 'string' ? options.policyFingerprint : null
  let policySource = 'explicit'
  const hubPolicyOptions = {
    env,
    hubUrl: options.hubUrl,
    // 思源内核与 hub 共用 fetchImpl；只有显式指定 hubFetchImpl 或未传 readOnlyTools 时才读取 hub 策略。
    fetchImpl: options.hubFetchImpl || fetchImpl,
    hubTimeoutMs: options.hubTimeoutMs,
  }
  if (
    !remove &&
    (!Array.isArray(readOnlyTools) || options.hubFetchImpl || options.revalidatePolicy === true)
  ) {
    const { fetchHubToolPolicy } = await import('./adapters.js')
    const policy = await fetchHubToolPolicy(hubPolicyOptions)
    readOnlyTools = policy.readOnlyTools
    policyFingerprint = policy.fingerprint
    policySource = 'hub'
  }

  let currentCapabilities = Array.isArray(options.capabilities) ? options.capabilities : []
  if (currentCapabilities.length === 0 && serverPlan.existing?.enabled) {
    try {
      currentCapabilities = (await client.listCapabilities()).filter(
        (cap) => cap?.source === 'mcp' && (cap.ownerId === serverPlan.existing.id || cap.ownerName === SIYUAN_SERVER_NAME),
      )
    } catch {
      currentCapabilities = []
    }
  }

  const currentPolicy = conf?.ai?.agent?.approvalPolicy || { default: 'risk', overrides: {} }
  const serverIdForPlan = serverPlan.existing?.id || previousState?.serverId || null
  let plannedOverrides = {}
  let approvalPlan
  if (remove) {
    approvalPlan = planApprovalPolicy(currentPolicy, {
      serverId: serverIdForPlan,
      previousManagedKeys: previousState?.managedOverrideKeys || [],
      overrides: {},
    })
  } else if (currentCapabilities.length > 0 && serverIdForPlan) {
    plannedOverrides = buildSiyuanGateOverrides(currentCapabilities, serverIdForPlan, readOnlyTools)
    approvalPlan = planApprovalPolicy(currentPolicy, {
      serverId: serverIdForPlan,
      previousManagedKeys: previousState?.managedOverrideKeys || [],
      overrides: plannedOverrides,
    })
  } else {
    // 服务尚未连接时，无法获得 capability id；先按 hub 白名单预览大致分类，实际写入前再计算。
    approvalPlan = { policy: currentPolicy, changed: true, managedKeys: [], overrideCount: 0, pending: true }
  }

  const changed = Boolean(blockPlan.changed || serverPlan.changed || approvalPlan.changed)
  if (!changed) {
    stdout.write(`思源适配：${paths.agents}\n`)
    stdout.write('托管块、MemPalace MCP 与写门禁均已是最新，无需修改。\n')
    return { ok: true, code: 0, action: 'unchanged', changed: false, target: paths.agents }
  }

  stdout.write(`思源适配工作空间：${paths.workspace}\n`)
  if (blockPlan.changed) {
    stdout.write(`托管块操作：${remove ? '移除' : blockPlan.action === 'append' ? '追加' : '更新'}（${paths.agents}，指针 ${pointerText.split(/\r?\n/).length} 行，≤5 行）\n`)
    if (!remove) stdout.write(`${renderManagedBlock(pointerText)}\n`)
  } else {
    stdout.write('托管块：已是最新，无需修改。\n')
  }

  if (serverPlan.action === 'keep-unmanaged') {
    stdout.write('MemPalace MCP：检测到用户自建的 mempalace 服务（非 hunyi 添加），--remove 将保留它。\n')
  } else if (serverPlan.changed) {
    stdout.write(
      `MemPalace MCP：${remove ? '移除' : serverPlan.action === 'append' ? '新增' : '更新'} ai.mcp.servers → http ${expectedMcpUrl}（enabled，trustToolAnnotations=false，授权由 approvalPolicy 显式控制）\n`,
    )
  } else if (remove && !hadServerBefore) {
    stdout.write('MemPalace MCP：不存在，无需移除。\n')
  } else {
    stdout.write(`MemPalace MCP：已配置（${expectedMcpUrl}），无需修改。\n`)
  }

  if (approvalPlan.pending) {
    const roCount = Array.isArray(readOnlyTools) ? readOnlyTools.length : 0
    stdout.write(
      `写门禁：服务连接后通过思源内核 API 设置 approvalPolicy（${remove ? '移除受管覆盖' : `按 hub readOnlyHint：约 ${roCount} 个只读工具 → allow，写入工具 → confirm`}）\n`,
    )
  } else if (approvalPlan.changed) {
    const values = Object.values(plannedOverrides)
    const allowCount = values.filter((item) => item.default === 'allow').length
    const confirmCount = values.filter((item) => item.default === 'confirm').length
    stdout.write(
      remove
        ? '写门禁：移除 MemPalace 受管 approvalPolicy 覆盖（保留其他工具的审批设置）。\n'
        : `写门禁：更新 approvalPolicy → ${confirmCount} 个工具 confirm，${allowCount} 个只读工具 allow。\n`,
    )
  } else {
    stdout.write('写门禁：已是最新，无需修改。\n')
  }

  if (dryRun) {
    stdout.write('\n[dry-run] 未修改任何配置。\n')
    const parts = []
    if (blockPlan.changed) parts.push(remove ? 'block-remove' : blockPlan.action)
    if (serverPlan.changed) parts.push(remove ? 'mcp-remove' : serverPlan.action === 'append' ? 'mcp-add' : 'mcp-update')
    if (approvalPlan.pending || approvalPlan.changed) parts.push(remove ? 'gate-remove' : 'gate')
    if (remove && serverPlan.action === 'keep-unmanaged') parts.push('keep-unmanaged-mcp')
    const action = remove ? (parts.length > 0 ? `remove:${parts.join('+')}` : 'unchanged') : (parts.length > 0 ? parts.join('+') : 'unchanged')
    return {
      ok: true,
      code: 0,
      dryRun: true,
      changed: false,
      wouldChange: changed,
      target: paths.agents,
      action,
    }
  }

  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || process.stdout,
    }))
    const accepted = await confirm('\n确认写入以上思源适配变更？[y/N] ')
    if (!accepted) {
      stdout.write('未确认，已取消；没有修改任何配置。\n')
      return { ok: false, code: 1, cancelled: true, changed: false, target: paths.agents }
    }
  }

  const currentAgentsText = existsSync(paths.agents) ? readFileSync(paths.agents, 'utf8') : ''
  if (currentAgentsText !== existingAgents) {
    throw new AdapterError(`${paths.agents} 在确认期间被其他进程修改，已中止写入；请重新运行 hunyi setup siyuan`)
  }
  // 确认期间若 ai.mcp.servers 被并发修改，旧快照整表 patch 会丢失其他 MCP 配置；重新读取原始表比对。
  const latestConf = await client.getConf()
  const latestServers = Array.isArray(latestConf?.ai?.mcp?.servers) ? latestConf.ai.mcp.servers : []
  if (JSON.stringify(latestServers) !== JSON.stringify(currentServers)) {
    throw new AdapterError('思源 ai.mcp.servers 在确认期间被其他进程修改，已中止写入；请重新运行 hunyi setup siyuan')
  }
  // 确认后、写入前重新读取 hub 工具策略并校验指纹；变化则拒绝写入旧权限快照。
  if (!remove && policySource === 'hub') {
    const { fetchHubToolPolicy } = await import('./adapters.js')
    const latestPolicy = await fetchHubToolPolicy(hubPolicyOptions)
    if (policyFingerprint && latestPolicy.fingerprint !== policyFingerprint) {
      throw new AdapterError(
        `hub 工具策略在确认期间发生变化（指纹 ${policyFingerprint} → ${latestPolicy.fingerprint}），已中止写入旧权限；请重新运行 hunyi setup siyuan 预览并确认`,
      )
    }
  }

  const backups = []
  const actions = []
  if (paths.conf && existsSync(paths.conf)) {
    backups.push(backupFile(dshHome, paths.conf, readFileSync(paths.conf, 'utf8'), now))
  }
  if (blockPlan.changed && existsSync(paths.agents)) {
    backups.push(backupFile(dshHome, paths.agents, existingAgents, now))
  }

  let serverId = null
  let finalManagedKeys = []
  let expectedApprovals = {}
  let finalApprovalChanged = false
  const previousManagedKeys = Array.isArray(previousState?.managedOverrideKeys)
    ? previousState.managedOverrideKeys
    : []
  try {
    // 1. MCP server
    if (serverPlan.changed) {
      await client.patch({ ai: { mcp: { servers: serverPlan.servers } } })
      actions.push({ id: 'siyuan-mcp', action: serverPlan.action, url: expectedMcpUrl })
    }

    const confAfterMcp = await client.getConf()
    const currentServer = (confAfterMcp?.ai?.mcp?.servers || []).find((server) => server?.name === SIYUAN_SERVER_NAME) || null
    serverId = currentServer?.id || null

    // 2. 写门禁：需要 MCP 已连接并有 capabilities
    if (remove) {
      const freshPolicy = confAfterMcp?.ai?.agent?.approvalPolicy || currentPolicy
      const removedPolicy = planApprovalPolicy(freshPolicy, {
        serverId: previousState?.serverId || serverId || serverIdForPlan,
        previousManagedKeys: previousState?.managedOverrideKeys || [],
        overrides: {},
      })
      if (removedPolicy.changed) {
        await client.patch({ ai: { agent: { approvalPolicy: removedPolicy.policy } } })
        finalApprovalChanged = true
        actions.push({ id: 'siyuan-gate', action: 'remove' })
      }
    } else {
      const capabilities = await waitForSiyuanCapabilities(client, {
        serverId,
        timeoutMs: options.capabilityWaitMs ?? 20000,
        intervalMs: options.capabilityPollMs ?? 500,
      })
      if (capabilities.length === 0) {
        throw new AdapterError(
          'MemPalace MCP 已登记，但思源尚未发现 MCP 工具；请检查思源设置 → AI → MCP 的连接状态后重新运行 hunyi setup siyuan',
        )
      }
      const newOverrides = buildSiyuanGateOverrides(capabilities, serverId, readOnlyTools)
      const freshPolicy = confAfterMcp?.ai?.agent?.approvalPolicy || currentPolicy
      const gatePlan = planApprovalPolicy(freshPolicy, {
        serverId,
        previousManagedKeys: previousState?.managedOverrideKeys || [],
        overrides: newOverrides,
      })
      if (gatePlan.changed) {
        await client.patch({ ai: { agent: { approvalPolicy: gatePlan.policy } } })
        finalApprovalChanged = true
        actions.push({ id: 'siyuan-gate', action: 'update', overrideCount: gatePlan.overrideCount })
      }
      finalManagedKeys = gatePlan.managedKeys
      expectedApprovals = Object.fromEntries(
        finalManagedKeys
          .filter((key) => Object.prototype.hasOwnProperty.call(newOverrides, key))
          .map((key) => [key, newOverrides[key].default]),
      )
    }

    // 3. AGENTS.md 托管块（文件原子写）
    if (blockPlan.changed) {
      const mode = existsSync(paths.agents) ? statSync(paths.agents).mode : undefined
      atomicWrite(paths.agents, blockPlan.content, mode)
      actions.push({ id: 'siyuan-pointer', action: blockPlan.action })
    }

    // 4. 读回校验
    const verifyConf = await client.getConf()
    const verifyServers = Array.isArray(verifyConf?.ai?.mcp?.servers) ? verifyConf.ai.mcp.servers : []
    const verifyServer = verifyServers.find((server) => server?.name === SIYUAN_SERVER_NAME) || null
    if (remove) {
      if (serverPlan.action === 'remove' && verifyServer) {
        throw new AdapterError('移除后读回校验失败：思源 ai.mcp.servers 仍包含 mempalace')
      }
      const verifyOverrides = verifyConf?.ai?.agent?.approvalPolicy?.overrides || {}
      const stillManaged = previousManagedKeys.filter((key) => Object.prototype.hasOwnProperty.call(verifyOverrides, key))
      if (stillManaged.length > 0) {
        throw new AdapterError(`移除后读回校验失败：仍有 ${stillManaged.length} 条 hunyi 管理的 approvalPolicy 覆盖`)
      }
    } else {
      if (
        !verifyServer ||
        verifyServer.enabled !== true ||
        verifyServer.type !== 'http' ||
        verifyServer.url.replace(/\/+$/, '') !== expectedMcpUrl.replace(/\/+$/, '')
      ) {
        throw new AdapterError('写入后读回校验失败：思源 MCP 配置不一致')
      }
      const verifyOverrides = verifyConf?.ai?.agent?.approvalPolicy?.overrides || {}
      const missing = finalManagedKeys.filter((key) => !Object.prototype.hasOwnProperty.call(verifyOverrides, key))
      if (missing.length > 0) {
        throw new AdapterError(`写入后读回校验失败：缺少 ${missing.length} 条 approvalPolicy 覆盖`)
      }
      const mismatched = Object.entries(expectedApprovals)
        .filter(([key, expected]) => effectiveApproval(verifyOverrides[key]) !== expected)
      if (mismatched.length > 0) {
        throw new AdapterError(`写入后读回校验失败：${mismatched.length} 条 approvalPolicy 值与预期不一致`)
      }
    }
    const readbackAgents = existsSync(paths.agents) ? readFileSync(paths.agents, 'utf8') : ''
    const checkedBlock = inspectManagedBlock(readbackAgents)
    if (remove) {
      if (checkedBlock.status !== 'absent') throw new AdapterError('移除后读回校验失败：思源 AGENTS.md 托管块仍存在')
    } else if (
      checkedBlock.status !== 'valid' ||
      normalizeBlockText(checkedBlock.text) !== normalizeBlockText(renderManagedBlock(pointerText))
    ) {
      throw new AdapterError('写入后读回校验失败：思源 AGENTS.md 托管块内容不一致')
    }

    // 5. 状态文件：纳入同一事务；写入失败由 catch 写失败回执并保留备份/恢复信息。
    const stateTarget = stateFile(dshHome)
    try {
      writeSiyuanState(dshHome, {
        workspace: paths.workspace,
        agents: paths.agents,
        conf: paths.conf,
        serverName: SIYUAN_SERVER_NAME,
        serverId: remove ? null : serverId,
        addedMcpServer: remove ? false : Boolean(previousState?.addedMcpServer || !hadServerBefore),
        managedOverrideKeys: remove ? [] : finalManagedKeys,
        policyFingerprint: remove ? null : policyFingerprint,
        updatedAt: now.toISOString(),
      })
    } catch (error) {
      throw new AdapterError(
        `思源适配状态文件写入失败（${stateTarget}）：${error?.message || String(error)}；配置已变更，请重新运行 hunyi setup siyuan 或使用备份恢复`,
      )
    }
    actions.push({ id: 'siyuan-state', action: 'write' })
  } catch (error) {
    const failedReceipt = writeReceipt(
      dshHome,
      'siyuan-setup-failed',
      {
        kind: 'siyuan-setup',
        status: 'failed',
        action: remove ? 'remove' : 'apply',
        target: paths.agents,
        stateFile: stateFile(dshHome),
        workspace: paths.workspace,
        error: error?.message || String(error),
        actions,
        backups,
      },
      { now },
    )
    const detail = actions.length > 0 || backups.length > 0
      ? `；已完成步骤：${actions.map((item) => item.id).join('、') || '无'}；备份：${backups.join('、') || '无'}；失败回执：${failedReceipt || '写入失败'}`
      : ''
    throw new AdapterError(`${error?.message || String(error)}${detail}`)
  }

  const receipt = writeReceipt(
    dshHome,
    'siyuan-setup',
    {
      kind: 'siyuan-setup',
      action: remove ? 'remove' : 'apply',
      target: paths.agents,
      workspace: paths.workspace,
      serverId: remove ? null : serverId,
      managedOverrideCount: finalManagedKeys.length,
      blockChanged: blockPlan.changed,
      serverChanged: serverPlan.changed,
      approvalChanged: finalApprovalChanged,
      policyFingerprint: remove ? null : policyFingerprint,
      backups,
      pointerLines: pointerText.split(/\r?\n/).length,
    },
    { now },
  )
  stdout.write(`\n完成：${paths.agents} 与思源配置已读回校验。\n`)
  for (const backup of backups) stdout.write(`备份：${backup}\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  return {
    ok: true,
    code: 0,
    action: remove ? 'remove' : 'apply',
    changed: true,
    target: paths.agents,
    backups,
    receipt,
    serverId: remove ? null : serverId,
    managedOverrideCount: finalManagedKeys.length,
    policyFingerprint: remove ? null : policyFingerprint,
  }
}
