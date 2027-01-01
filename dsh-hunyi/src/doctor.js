/**
 * hunyi doctor：只读自检，输出“正常 / 异常 / 盲区”与精确修复建议。
 * 不创建目录、不修改配置、不写入 MemPalace。
 */
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import { inspectOpenCodeAdapter } from './adapters.js'
import { ALLOWED_ENTRY_KEYS, auditErrorMarkerPath, monthKey } from './audit.js'
import { inspectSiyuanAdapter } from './siyuan.js'
import { POINTER_TEXT } from './config.js'
import { buildWhitelist, checkHubHealth, createHubClient } from './hub.js'
import { inspectHunyiKeys } from './init.js'
import { formatWriterInspection, inspectMemPalaceWriters } from './writers.js'
import { SEED_KEYS } from './seeds.js'
import {
  DEFAULT_PROFILE,
  findDshCli,
  hunyiRootDir,
  hubUrls,
  parseAuditDirFromRow,
  profileDir,
  readDshVersion,
  resolveAuditDir,
  resolveDshHome,
  runDumpConfig,
  whitelistCachePath,
} from './paths.js'

export { parseAuditDirFromRow }

export const EXPECTED_DSH_MAJOR_MINOR = [0, 4]

/** 解析形如 `0.4.0-rc.2` 的版本；失败返回 null。 */
export function parseSemver(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(version || '').trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || null,
  }
}

function comparePrerelease(a, b) {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  const as = a.split('.')
  const bs = b.split('.')
  const length = Math.max(as.length, bs.length)
  for (let i = 0; i < length; i += 1) {
    const x = as[i]
    const y = bs[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return Number(x) < Number(y) ? -1 : 1
    if (xn) return -1
    if (yn) return 1
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * v0.1 兼容范围：>=0.4.0-rc.2 <0.5.0。
 */
export function isSupportedDshVersion(version) {
  const parsed = parseSemver(version)
  if (!parsed) return false
  if (parsed.major !== 0 || parsed.minor !== 4) return false
  if (parsed.patch > 0) return true
  if (parsed.prerelease === null) return true
  return comparePrerelease(parsed.prerelease, 'rc.2') >= 0
}

/**
 * 从 `dsh --dump-config` 或本包 patch 中提取顶层/列表行（按 id）。
 * 只用于检查已知的插件行；不尝试做完整 YAML 解析。
 */
export function parseRows(text) {
  const lines = String(text || '').split(/\r?\n/)
  const starts = []
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(\s*)- id:\s*(['"]?)([A-Za-z0-9_.:-]+)\2\s*$/.exec(lines[i])
    if (match) starts.push({ index: i, indent: match[1].length, id: match[3] })
  }
  const rows = new Map()
  for (let i = 0; i < starts.length; i += 1) {
    const current = starts[i]
    let end = lines.length
    for (let j = i + 1; j < starts.length; j += 1) {
      if (starts[j].indent <= current.indent) {
        end = starts[j].index
        break
      }
    }
    const raw = lines.slice(current.index, end).join('\n')
    if (!rows.has(current.id)) rows.set(current.id, { id: current.id, raw })
  }
  return rows
}

export function rowIsDisabled(raw) {
  return /^\s*disabled:\s*(?:true|"true"|'true')\s*$/m.test(String(raw || ''))
}

function rowHas(row, fragment) {
  return String(row?.raw || '').includes(fragment)
}

function rowHasReconnect(row) {
  return /reconnect:\s*\n\s+enabled:\s*true\b/.test(String(row?.raw || ''))
}

function readJsonFile(file) {
  try {
    if (!existsSync(file)) return { exists: false, ok: false, value: null }
    const text = readFileSync(file, 'utf8')
    return { exists: true, ok: true, value: JSON.parse(text) }
  } catch (error) {
    return { exists: true, ok: false, value: null, error: error?.message || String(error) }
  }
}

function isWritableDirectory(dir) {
  try {
    const stat = statSync(dir)
    if (!stat.isDirectory()) return { ok: false, exists: true, error: '路径不是目录' }
    accessSync(dir, constants.W_OK)
    return { ok: true, exists: true }
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, error: '目录尚未创建' }
    return { ok: false, exists: true, error: error?.message || String(error) }
  }
}

function findExistingParent(dir) {
  let current = path.resolve(dir)
  while (true) {
    if (existsSync(current)) return current
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function buildAdapterList({
  dshVersion,
  pluginInstalled,
  dshHome,
  opencodeStatus = 'not-managed',
  opencodeGateActive = false,
  opencodeMcpOk = false,
  siyuanStatus = 'not-verified',
  siyuanServerOk = false,
}) {
  const manifestFile = path.join(hunyiRootDir(dshHome), 'adapters.json')
  const manifest = readJsonFile(manifestFile)
  const opencodeCapabilities = opencodeStatus === 'active'
    ? ['inject', 'mcp', 'gate', 'audit']
    : opencodeStatus === 'partial'
      ? ['inject', ...(opencodeMcpOk ? ['mcp'] : [])]
      : opencodeStatus === 'drifted'
        ? ['inject']
        : []
  const opencodePending = opencodeStatus === 'active'
    ? []
    : opencodeStatus === 'partial'
      ? [...(opencodeMcpOk ? [] : ['mcp']), ...(opencodeGateActive ? [] : ['gate']), 'audit']
      : opencodeStatus === 'drifted'
        ? [...(opencodeMcpOk ? [] : ['mcp']), ...(opencodeGateActive ? [] : ['gate']), 'audit']
        : ['inject', 'mcp', 'gate', 'audit']
  const siyuanCapabilities = siyuanStatus === 'active'
    ? ['inject', 'mcp', 'gate', 'audit']
    : siyuanStatus === 'partial'
      ? (siyuanServerOk ? ['inject', 'mcp'] : ['inject'])
      : siyuanStatus === 'drifted'
        ? ['inject']
        : []
  const siyuanPending = siyuanStatus === 'active'
    ? []
    : siyuanStatus === 'partial'
      ? (siyuanServerOk ? ['gate', 'audit'] : ['mcp', 'gate', 'audit'])
      : siyuanStatus === 'drifted'
        ? ['mcp', 'gate', 'audit']
        : ['inject', 'mcp', 'gate', 'audit']
  const opencodeNotes = {
    active: '托管块已安装且与当前指针一致；MemPalace MCP 已配置；写门禁由 OpenCode permissions 提供；审计通过本地会话库按需导入（hunyi audit import，仅元数据，非实时钩子）',
    partial: opencodeMcpOk
      ? '托管块与 MCP 已就绪，但 OpenCode 写门禁 permissions 未生效；运行 hunyi setup opencode'
      : '托管块已就绪，但 MemPalace MCP 未正确配置；运行 hunyi setup opencode 补齐 MCP 与写门禁',
    drifted: '托管块与当前指针不一致，运行 hunyi setup opencode 更新',
    malformed: 'AGENTS.md 托管块标记异常，需要人工修复',
    'not-managed': '未安装 OpenCode 托管块；写门禁与审计未接入',
  }[opencodeStatus] || '未安装 OpenCode 托管块；写门禁与审计未接入'
  const builtin = [
    {
      name: 'dsh',
      capabilities: pluginInstalled ? ['inject', 'mcp', 'gate', 'audit'] : [],
      ...(pluginInstalled ? {} : { pending: ['inject', 'mcp', 'gate', 'audit'] }),
      status: pluginInstalled ? 'active' : 'missing',
      version: dshVersion || 'unknown',
      notes: pluginInstalled
        ? '主载体与总装配器；能力由 dsh-hunyi 插件提供'
        : '插件未完整安装，能力尚未生效',
    },
    {
      name: 'opencode',
      capabilities: opencodeCapabilities,
      ...(opencodePending.length > 0 ? { pending: opencodePending } : {}),
      status: opencodeStatus,
      version: null,
      notes: opencodeNotes,
    },
    {
      name: 'siyuan',
      capabilities: siyuanCapabilities,
      ...(siyuanPending.length > 0 ? { pending: siyuanPending } : {}),
      status: siyuanStatus,
      version: null,
      notes: siyuanStatus === 'active'
        ? '思源智能体：托管块 + ai.mcp.servers 的 MemPalace HTTP MCP + approvalPolicy 写门禁；审计通过本地会话目录按需导入（hunyi audit import，仅元数据，非实时钩子）'
        : siyuanStatus === 'not-verified'
          ? '未找到思源工作空间或尚未接入；MCP/写门禁待配置'
          : '思源适配未就绪；运行 hunyi setup siyuan 预览并配置',
    },
    {
      name: 'other-mcp-client',
      capabilities: ['mcp'],
      status: 'external',
      version: null,
      notes: '直接连接本机 HTTP hub，不依赖 dsh 常驻',
    },
  ]

  let manifestError = null
  let customAdapters = []
  if (manifest.exists) {
    if (!manifest.ok) {
      manifestError = manifest.error
    } else if (manifest.value && Array.isArray(manifest.value.adapters)) {
      customAdapters = manifest.value.adapters.filter((item) => item && typeof item.name === 'string')
    } else {
      manifestError = 'adapters.json 缺少 adapters 数组'
    }
  }

  const adapters = builtin.map((item) => ({ ...item, capabilities: [...item.capabilities] }))
  for (const custom of customAdapters) {
    const existing = adapters.find((item) => item.name === custom.name)
    if (existing) {
      // 内置适配器的能力/状态以实时检测为准，自定义清单只能补充路径/版本/备注。
      if (custom.version !== undefined) existing.version = custom.version
      if (custom.path !== undefined) existing.path = custom.path
      if (custom.notes !== undefined) existing.notes = custom.notes
    } else {
      adapters.push({
        name: custom.name,
        capabilities: Array.isArray(custom.capabilities) ? [...custom.capabilities] : [],
        status: custom.status || 'external',
        version: custom.version ?? null,
        notes: custom.notes || '',
        ...(custom.path ? { path: custom.path } : {}),
      })
    }
  }

  const inventoryMismatches = []
  if (manifest.exists && manifest.ok) {
    const inventory = Array.isArray(manifest.value?.inventory) ? manifest.value.inventory : null
    if (!inventory) {
      inventoryMismatches.push('清单缺少 inventory 字段')
    } else {
      for (const adapter of builtin) {
        const saved = inventory.find((item) => item?.name === adapter.name)
        if (!saved) {
          inventoryMismatches.push(`${adapter.name}（清单中缺失）`)
          continue
        }
        const savedCaps = Array.isArray(saved.capabilities) ? [...saved.capabilities].sort() : []
        const liveCaps = [...adapter.capabilities].sort()
        if (saved.status !== adapter.status || JSON.stringify(savedCaps) !== JSON.stringify(liveCaps)) {
          inventoryMismatches.push(`${adapter.name}（清单：${saved.status}/${savedCaps.join('+') || '无'} → 实时：${adapter.status}/${liveCaps.join('+') || '无'}）`)
        }
      }
    }
  }

  return { adapters, manifestFile, manifestPresent: manifest.exists, manifestError, inventoryMismatches }
}

function checkProfileAndRows({ dshHome, profile, dshCli, env }) {
  const checks = []
  const dir = profileDir(dshHome, profile)
  const pkgFile = path.join(dir, 'package.json')
  const pkg = readJsonFile(pkgFile)
  let pluginInstalled = false
  let pluginVersion = null

  if (!pkg.exists) {
    checks.push({
      id: 'profile',
      title: 'dsh profile 与插件',
      status: 'fail',
      message: `未找到 profile：${dir}`,
      fix: `先运行外部引导命令：dsh plugin --profile ${profile} add ./dsh-hunyi`,
    })
    return { checks, pluginInstalled, pluginVersion, rows: new Map(), rowsSource: null, profileDir: dir }
  }

  if (!pkg.ok) {
    checks.push({
      id: 'profile',
      title: 'dsh profile 与插件',
      status: 'fail',
      message: `profile package.json 无法解析：${pkg.error}`,
      fix: `检查 ${pkgFile} 是否为合法 JSON`,
    })
    return { checks, pluginInstalled, pluginVersion, rows: new Map(), rowsSource: null, profileDir: dir }
  }

  const hasDependency = Boolean(pkg.value?.dependencies?.['dsh-hunyi'])
  const bundles = Array.isArray(pkg.value?.dsh?.profile?.bundles) ? pkg.value.dsh.profile.bundles : []
  const hasBundle = bundles.includes('dsh-hunyi')
  const installedDir = path.join(dir, 'node_modules', 'dsh-hunyi')
  const installedPkg = readJsonFile(path.join(installedDir, 'package.json'))
  const hasEntry = existsSync(path.join(installedDir, 'index.js')) && existsSync(path.join(installedDir, 'cordis.patch.yml'))
  pluginInstalled = hasDependency && hasBundle && installedPkg.ok && hasEntry
  pluginVersion = installedPkg.ok ? installedPkg.value?.version || null : null

  if (pluginInstalled) {
    checks.push({
      id: 'profile',
      title: 'dsh profile 与插件',
      status: 'ok',
      message: `profile ${profile} 已安装 dsh-hunyi${pluginVersion ? ` ${pluginVersion}` : ''}，并已加入 bundles`,
    })
  } else {
    const missing = []
    if (!hasDependency) missing.push('dependencies 缺少 dsh-hunyi')
    if (!hasBundle) missing.push('dsh.profile.bundles 缺少 dsh-hunyi')
    if (!installedPkg.ok) missing.push('node_modules/dsh-hunyi/package.json 不可用')
    else if (!hasEntry) missing.push('安装包缺少 index.js 或 cordis.patch.yml')
    checks.push({
      id: 'profile',
      title: 'dsh profile 与插件',
      status: 'fail',
      message: `profile ${profile} 中的浑仪插件不完整：${missing.join('；')}`,
      fix: `在仓库目录运行：dsh plugin --profile ${profile} add ./dsh-hunyi`,
    })
  }

  // 优先用宿主实际组合后的配置；失败时回退到安装包的 patch（盲区提示）。
  let rows = new Map()
  let rowsSource = null
  const dump = dshCli ? runDumpConfig(dshCli, profile, dshHome, env) : { ok: false, stderr: '未找到 dsh CLI' }
  if (dump.ok) {
    rows = parseRows(dump.stdout)
    rowsSource = 'dump-config'
  } else {
    const patchFile = path.join(installedDir, 'cordis.patch.yml')
    if (existsSync(patchFile)) {
      rows = parseRows(readFileSync(patchFile, 'utf8'))
      rowsSource = 'bundle-patch'
    }
    checks.push({
      id: 'composed-config',
      title: '配置组合检查',
      status: 'warn',
      message: `无法读取 dsh --dump-config（${String(dump.stderr || '').trim().split(/\r?\n/).pop() || '未知原因'}）；已回退读取安装包 patch，无法发现 profile 覆盖`,
      fix: `确认 dsh CLI 可用后重新运行 hunyi doctor；当前浑仪配置可能被 profile 的 cordis.patch.yml 覆盖`,
    })
  }

  if (rows.size > 0) {
    const mcpRow = rows.get('hunyi-mempalace')
    if (!mcpRow) {
      checks.push({
        id: 'mcp-config',
        title: 'MemPalace MCP 配置',
        status: 'fail',
        message: '组合配置中缺少 hunyi-mempalace 行',
        fix: `重新安装插件：dsh plugin --profile ${profile} add ./dsh-hunyi`,
      })
    } else if (rowIsDisabled(mcpRow.raw)) {
      checks.push({
        id: 'mcp-config',
        title: 'MemPalace MCP 配置',
        status: 'fail',
        message: 'hunyi-mempalace 行被 disabled: true 禁用',
        fix: `检查 profile 的 cordis.patch.yml 是否禁用了 id=hunyi-mempalace`,
      })
    } else {
      const issues = []
      if (!rowHas(mcpRow, 'serverName: mempalace')) issues.push('serverName 不是 mempalace')
      if (!rowHas(mcpRow, 'transport: streamable-http')) issues.push('transport 不是 streamable-http')
      if (!rowHas(mcpRow, 'url: http://127.0.0.1:8765/mcp')) issues.push('url 不是 http://127.0.0.1:8765/mcp')
      if (!rowHas(mcpRow, 'toolLoading: on-demand')) issues.push('toolLoading 不是 on-demand')
      if (!rowHas(mcpRow, 'failOnStartupError: false')) issues.push('failOnStartupError 不是 false')
      if (!rowHasReconnect(mcpRow)) issues.push('reconnect.enabled 不是 true')
      checks.push({
        id: 'mcp-config',
        title: 'MemPalace MCP 配置',
        status: issues.length === 0 ? 'ok' : 'warn',
        message:
          issues.length === 0
            ? 'streamable-http 指向本机 hub；on-demand；启动失败不阻塞；自动重连已开启'
            : `与设计默认值有偏差：${issues.join('；')}`,
        ...(issues.length === 0
          ? {}
          : { fix: '编辑本插件行配置（id=hunyi-mempalace）；确认这是有意的覆盖' }),
      })
    }

    const pluginRow = rows.get('hunyi')
    if (!pluginRow) {
      checks.push({
        id: 'plugin-config',
        title: '入口指针/门禁/审计配置',
        status: 'fail',
        message: '组合配置中缺少 hunyi 行',
        fix: `重新安装插件：dsh plugin --profile ${profile} add ./dsh-hunyi`,
      })
    } else if (rowIsDisabled(pluginRow.raw)) {
      checks.push({
        id: 'plugin-config',
        title: '入口指针/门禁/审计配置',
        status: 'fail',
        message: 'hunyi 行被 disabled: true 禁用',
        fix: '检查 profile 的 cordis.patch.yml 是否禁用了 id=hunyi',
      })
    } else {
      const disabledParts = []
      if (/pointer:\s*\n\s+enabled:\s*false\b/.test(pluginRow.raw)) disabledParts.push('pointer')
      if (/gate:\s*\n\s+enabled:\s*false\b/.test(pluginRow.raw)) disabledParts.push('gate')
      if (/audit:\s*\n\s+enabled:\s*false\b/.test(pluginRow.raw)) disabledParts.push('audit')
      const pointerLines = POINTER_TEXT.split('\n').length
      checks.push({
        id: 'plugin-config',
        title: '入口指针/门禁/审计配置',
        status: disabledParts.length === 0 ? 'ok' : 'warn',
        message:
          disabledParts.length === 0
            ? `插件已启用；入口指针 ${pointerLines} 行（不含规则正文）；门禁与审计默认开启`
            : `以下功能被显式关闭：${disabledParts.join('、')}`,
        ...(disabledParts.length === 0 ? {} : { fix: '确认这是有意关闭；否则在 hunyi 行配置中改回 enabled: true' }),
      })
    }
  } else {
    checks.push({
      id: 'plugin-config',
      title: '入口指针/门禁/审计配置',
      status: 'warn',
      message: '无法解析插件配置组合（盲区）',
      fix: `运行 dsh --profile ${profile} --dump-config 检查配置是否损坏`,
    })
  }
  return { checks, pluginInstalled, pluginVersion, rows, rowsSource, profileDir: dir }
}

/**
 * 运行 doctor 并返回结构化报告。
 * @param {object} options
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.profile]
 * @param {string} [options.dshHome]
 * @param {string|null} [options.dshCli] undefined=自动发现；null=禁用
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string} [options.hubUrl]
 * @param {Date} [options.now]
 * @param {string} [options.auditDir]
 */
export async function runDoctor(options = {}) {
  const env = options.env || process.env
  const profile = options.profile || DEFAULT_PROFILE
  const dshHome = options.dshHome ? path.resolve(options.dshHome) : resolveDshHome(env)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const now = options.now || new Date()
  const checks = []

  const dshCli = options.dshCli === undefined ? findDshCli(env) : options.dshCli
  const dshVersion = options.dshVersion ?? (dshCli ? readDshVersion(dshCli, { ...env, DSH_HOME: dshHome }) : null)

  if (!dshCli) {
    checks.push({
      id: 'dsh-cli',
      title: 'dsh CLI 与版本',
      status: 'warn',
      message: '未找到 dsh CLI（盲区：无法执行 --dump-config 与版本检查）',
      fix: '设置 HUNYI_DSH_BIN 或 DSH_BIN 指向 dsh 可执行文件，或把 dsh 加入 PATH',
    })
  } else if (!dshVersion) {
    checks.push({
      id: 'dsh-cli',
      title: 'dsh CLI 与版本',
      status: 'fail',
      message: `dsh CLI 存在但无法读取版本：${dshCli}`,
      fix: '确认 dsh CLI 可执行，尝试运行 dsh -V 排查',
    })
  } else if (isSupportedDshVersion(dshVersion)) {
    checks.push({
      id: 'dsh-cli',
      title: 'dsh CLI 与版本',
      status: 'ok',
      message: `dsh ${dshVersion}（在 v0.1 验证范围 >=0.4.0-rc.2 <0.5.0 内）`,
    })
  } else {
    checks.push({
      id: 'dsh-cli',
      title: 'dsh CLI 与版本',
      status: 'warn',
      message: `dsh ${dshVersion} 超出 v0.1 验证范围 >=0.4.0-rc.2 <0.5.0（插件 API 可能漂移）`,
      fix: '在对应版本上运行最小插件验证；必要时调整 engines.dsh 与适配代码',
    })
  }

  const profileInfo = checkProfileAndRows({ dshHome, profile, dshCli, env })
  checks.push(...profileInfo.checks)

  let mcpUrl = null
  let healthUrl = null
  let hubUrlError = null
  try {
    const urls = hubUrls(env, options.hubUrl)
    mcpUrl = urls.mcpUrl
    healthUrl = urls.healthUrl
  } catch (error) {
    hubUrlError = error
  }
  const hubTimeoutMs = options.hubTimeoutMs ?? 2000

  const health = hubUrlError
    ? { ok: false, error: hubUrlError.message || String(hubUrlError) }
    : await checkHubHealth({ healthUrl, timeoutMs: hubTimeoutMs, fetchImpl, env })
  if (health.ok) {
    checks.push({
      id: 'hub',
      title: 'MemPalace hub 健康',
      status: 'ok',
      message: `GET ${healthUrl} 返回 ok`,
    })
  } else if (hubUrlError) {
    checks.push({
      id: 'hub',
      title: 'MemPalace hub 健康',
      status: 'fail',
      message: `hub 地址策略拒绝：${health.error}`,
      fix: '默认只允许本机 loopback hub；远程 hub 必须显式开启 allowRemote（HUNYI_ALLOW_REMOTE_HUB=1）、使用 HTTPS 并配置认证令牌，且通过服务身份校验',
    })
  } else {
    checks.push({
      id: 'hub',
      title: 'MemPalace hub 健康',
      status: 'fail',
      message: `无法访问 ${healthUrl}：${health.error}`,
      fix: '确认 MemPalace HTTP hub 已启动并监听本机 127.0.0.1:8765；不要另起 stdio 写者',
    })
  }

  const writers = options.writerInspection || inspectMemPalaceWriters({ env })
  if (writers.available === false) {
    checks.push({
      id: 'single-writer',
      title: 'MemPalace 单写者',
      status: 'warn',
      message: `无法检查本机写者进程（盲区：${writers.reason}）`,
      fix: '手动确认只运行一个本机 MemPalace HTTP hub，且没有额外的 stdio 写者',
    })
  } else if (writers.hubCount > 1 || writers.stdioCount > 0) {
    checks.push({
      id: 'single-writer',
      title: 'MemPalace 单写者',
      status: 'fail',
      message: `检测到多个写者：${formatWriterInspection(writers)}`,
      fix: '只保留一个本机 HTTP hub；关闭多余的 mempalace serve 或 stdio 写者后重新 doctor',
    })
  } else {
    checks.push({
      id: 'single-writer',
      title: 'MemPalace 单写者',
      status: 'ok',
      message: formatWriterInspection(writers),
    })
  }

  let whitelist = null
  let whitelistCache = null
  let hubClient = null
  let readOnlyTools = Array.isArray(options.readOnlyTools) ? options.readOnlyTools : null
  let hubToolNames = Array.isArray(options.hubTools) ? options.hubTools : null
  let policyFingerprint = null
  if (!health.ok) {
    checks.push({
      id: 'whitelist',
      title: '只读白名单',
      status: 'fail',
      message: 'hub 不可用，无法从 tools/list 生成只读白名单；门禁将 fail-closed（写操作要求确认）',
      fix: '先恢复 hub，再重新运行 hunyi doctor',
    })
  } else {
    try {
      const client = createHubClient({
        mcpUrl,
        healthUrl,
        timeoutMs: hubTimeoutMs,
        fetchImpl,
        env,
      })
      hubClient = client
      const tools = await client.listTools()
      whitelist = buildWhitelist(tools, { prefix: 'mcp__mempalace__' })
      policyFingerprint = whitelist.version
      readOnlyTools = whitelist.readOnly
        .filter((fullName) => fullName !== 'mcp__mempalace__load_tools')
        .map((fullName) => fullName.slice('mcp__mempalace__'.length))
      hubToolNames = tools
        .filter((tool) => tool && typeof tool.name === 'string' && tool.name.trim())
        .map((tool) => tool.name.trim())
      const cacheFile = whitelistCachePath(dshHome)
      const cache = readJsonFile(cacheFile)
      whitelistCache = { file: cacheFile, ...cache }

      if (!cache.exists) {
        checks.push({
          id: 'whitelist',
          title: '只读白名单',
          status: 'warn',
          message: `hub 返回 ${tools.length} 个工具；当前白名单版本 ${whitelist.version}（只读 ${whitelist.readOnlyCount}，含 load_tools；写入 ${whitelist.writeCount}）；本地缓存尚未生成（盲区）`,
          fix: '启动一次 dsh 会话，让插件后台刷新白名单并生成缓存，然后重新 doctor',
        })
      } else if (!cache.ok) {
        checks.push({
          id: 'whitelist',
          title: '只读白名单',
          status: 'warn',
          message: `hub 白名单版本 ${whitelist.version}；本地缓存无法解析：${cache.error}`,
          fix: '启动 dsh 触发插件刷新缓存（会自动覆盖损坏缓存）',
        })
      } else if (cache.value?.version !== whitelist.version) {
        checks.push({
          id: 'whitelist',
          title: '只读白名单',
          status: 'warn',
          message: `本地缓存版本 ${cache.value?.version || '未知'} 与 hub 当前版本 ${whitelist.version} 不一致`,
          fix: '启动 dsh 或调用一次 MemPalace 工具触发刷新；确认 hub 工具清单变更符合预期',
        })
      } else {
        checks.push({
          id: 'whitelist',
          title: '只读白名单',
          status: 'ok',
          message: `版本 ${whitelist.version} 与本地缓存一致；只读 ${whitelist.readOnlyCount}（含 load_tools），写入 ${whitelist.writeCount}（来自 hub 的 readOnlyHint）`,
        })
      }
    } catch (error) {
      checks.push({
        id: 'whitelist',
        title: '只读白名单',
        status: 'fail',
        message: `无法生成只读白名单：${error?.message || String(error)}`,
        fix: '确认 hub 的 /mcp 可访问且 tools/list 正常；门禁将对写入 fail-closed',
      })
    }
  }

  const pluginRow = profileInfo.rows?.get('hunyi') || null
  const configuredAuditDir = pluginRow ? parseAuditDirFromRow(pluginRow.raw) : null
  const auditDir = resolveAuditDir({
    env,
    dshHome,
    explicit: options.auditDir,
    configured: configuredAuditDir,
  })
  const auditInspection = inspectAuditDirectory(auditDir, now, { fromConfig: Boolean(configuredAuditDir) })
  if (auditInspection.status === 'ok') {
    const r = auditInspection.result
    const parts = [`目录可写：${r.dir}`]
    if (r.fromConfig) parts.push('来自插件 audit.dir 配置')
    if (r.pendingCreation) parts.push('尚未创建，将在首次记录时自动创建')
    if (r.existsCurrentFile) {
      parts.push(`本月文件 ${path.basename(r.currentFile)} 已存在`)
      if (typeof r.entries === 'number') parts.push(`${r.entries} 条记录`)
      if (r.fileWritable === false) parts.push(`警告：本月文件不可写（${r.fileError || '权限不足'}）`)
      if (r.lastEntrySuspiciousKeys?.length) {
        parts.push(`警告：最后一条包含非元数据字段 ${r.lastEntrySuspiciousKeys.join(', ')}`)
      }
    } else {
      parts.push(`本月文件 ${path.basename(r.currentFile)} 尚未生成`)
    }
    const auditWarn = r.lastEntrySuspiciousKeys?.length || r.readError || r.fileWritable === false
    checks.push({
      id: 'audit',
      title: '本地审计日志',
      status: auditWarn ? (r.fileWritable === false ? 'fail' : 'warn') : 'ok',
      message: parts.join('；'),
      ...(auditWarn
        ? { fix: '检查审计目录/当月 JSONL 文件是否只包含元数据且可写；不得写入正文、参数或个人信息' }
        : {}),
    })
  } else {
    checks.push({
      id: 'audit',
      title: '本地审计日志',
      status: 'fail',
      message: `审计目录不可写：${auditInspection.result?.error || '未知错误'}`,
      fix: auditInspection.fix,
    })
  }

  if (health.ok && hubClient) {
    try {
      const inspection = await inspectHunyiKeys(hubClient)
      const missingKeys = SEED_KEYS.filter((key) => !inspection.existing.has(key))
      if (inspection.duplicates.length > 0) {
        checks.push({
          id: 'hunyi-keys',
          title: 'wing_hunyi 逻辑 key',
          status: 'fail',
          message: `发现重复/别名冲突的 hunyi key：${inspection.duplicates.map((item) => `${item.key}(${item.drawers.map((d) => d.drawerId).join(',')})`).join('；')}`,
          fix: '人工检查重复抽屉，保留一个 canonical 条目后移走/归档多余条目',
        })
      } else if (missingKeys.length > 0) {
        checks.push({
          id: 'hunyi-keys',
          title: 'wing_hunyi 逻辑 key',
          status: 'warn',
          message: `wing_hunyi 缺少逻辑 key：${missingKeys.join('、')}`,
          fix: '运行 hunyi init 补齐缺失种子（不覆盖已有条目）',
        })
      } else {
        checks.push({
          id: 'hunyi-keys',
          title: 'wing_hunyi 逻辑 key',
          status: 'ok',
          message: `种子 key 齐全（${SEED_KEYS.length} 个）；重复/别名冲突 0；未归类抽屉 ${inspection.unmapped.length} 个`,
        })
      }
    } catch (error) {
      checks.push({
        id: 'hunyi-keys',
        title: 'wing_hunyi 逻辑 key',
        status: 'warn',
        message: `无法检查 wing_hunyi 逻辑 key（盲区）：${error?.message || String(error)}`,
        fix: '确认 MemPalace hub 的 mempalace_list_drawers 可访问',
      })
    }
  } else if (!health.ok) {
    checks.push({
      id: 'hunyi-keys',
      title: 'wing_hunyi 逻辑 key',
      status: 'warn',
      message: 'hub 不可用，无法检查 wing_hunyi 逻辑 key（盲区）',
      fix: '恢复 hub 后重新运行 hunyi doctor',
    })
  }

  const auditMarker = readJsonFile(auditErrorMarkerPath(dshHome))
  if (auditMarker.exists) {
    const detail = auditMarker.ok ? auditMarker.value : null
    const at = detail?.at ? `（记录时间 ${detail.at}）` : ''
    const dirNote = detail?.dir ? `；目录：${detail.dir}` : ''
    checks.push({
      id: 'audit-write-error',
      title: '审计日志写入告警',
      status: 'fail',
      message: `上次审计日志写入失败${at}${dirNote}：${detail?.message || auditMarker.error || '状态文件无法解析'}`,
      fix: '检查审计目录/磁盘权限；下一次成功写入会自动清除告警，仍失败请修复目录后重启会话',
    })
  }

  let opencodeInfo
  if (hubUrlError) {
    opencodeInfo = {
      status: 'unknown',
      gate: { status: 'unknown' },
      mcp: { configured: false },
      check: {
        id: 'opencode-adapter',
        title: 'OpenCode 适配器',
        status: 'warn',
        message: `hub 地址策略无效，跳过 OpenCode 适配检查：${hubUrlError.message || String(hubUrlError)}`,
        fix: '先修正 hub 连接配置，再重新运行 hunyi doctor',
      },
    }
    checks.push(opencodeInfo.check)
  } else {
    opencodeInfo = inspectOpenCodeAdapter({
      env,
      dshHome,
      ...(options.hubUrl ? { hubUrl: options.hubUrl } : {}),
      ...(options.opencodePaths ? { paths: options.opencodePaths } : {}),
      ...(options.mcpUrl ? { mcpUrl: options.mcpUrl } : {}),
      ...(readOnlyTools ? { readOnlyTools } : {}),
      ...(policyFingerprint ? { policyFingerprint } : {}),
    })
    checks.push(opencodeInfo.check)
    if (opencodeInfo.gateCheck) checks.push(opencodeInfo.gateCheck)
    if (opencodeInfo.commandCheck) checks.push(opencodeInfo.commandCheck)
  }

  let siyuanInfo
  if (hubUrlError) {
    siyuanInfo = {
      status: 'unknown',
      serverOk: false,
      gate: { status: 'unknown' },
      check: {
        id: 'siyuan-adapter',
        title: '思源适配器',
        status: 'warn',
        message: `hub 地址策略无效，跳过思源适配检查：${hubUrlError.message || String(hubUrlError)}`,
        fix: '先修正 hub 连接配置，再重新运行 hunyi doctor',
      },
    }
    checks.push(siyuanInfo.check)
  } else {
    siyuanInfo = inspectSiyuanAdapter({
      env,
      dshHome,
      ...(options.hubUrl ? { hubUrl: options.hubUrl } : {}),
      ...(options.siyuanPaths ? { paths: options.siyuanPaths } : {}),
      ...(options.mcpUrl ? { mcpUrl: options.mcpUrl } : {}),
      ...(readOnlyTools ? { readOnlyTools } : {}),
      ...(hubToolNames ? { hubTools: hubToolNames } : {}),
      ...(policyFingerprint ? { policyFingerprint } : {}),
    })
    checks.push(siyuanInfo.check)
    if (siyuanInfo.gateCheck) checks.push(siyuanInfo.gateCheck)
  }

  const adapterInfo = buildAdapterList({
    dshVersion,
    pluginInstalled: profileInfo.pluginInstalled,
    dshHome,
    opencodeStatus: opencodeInfo.status,
    opencodeGateActive: opencodeInfo.gate.status === 'active',
    opencodeMcpOk: opencodeInfo.mcp?.configured === true,
    siyuanStatus: siyuanInfo.status,
    siyuanServerOk: siyuanInfo.serverOk === true,
  })
  if (adapterInfo.manifestPresent && adapterInfo.manifestError) {
    checks.push({
      id: 'adapter-manifest',
      title: '适配器清单',
      status: 'warn',
      message: `适配器清单 ${adapterInfo.manifestFile} 无法读取：${adapterInfo.manifestError}`,
      fix: '修正该 JSON 文件的格式；不影响内置能力声明',
    })
  } else if (!adapterInfo.manifestPresent) {
    checks.push({
      id: 'adapter-manifest',
      title: '适配器清单',
      status: 'warn',
      message: `适配器清单尚未生成（${adapterInfo.manifestFile}）（盲区）`,
      fix: '运行 hunyi doctor --apply 生成/更新本地适配器清单',
    })
  } else if (adapterInfo.inventoryMismatches.length > 0) {
    checks.push({
      id: 'adapter-manifest',
      title: '适配器清单',
      status: 'warn',
      message: `适配器清单与实时检测不一致：${adapterInfo.inventoryMismatches.join('；')}`,
      fix: '运行 hunyi doctor --apply 更新本地适配器清单（不自动改宿主版本或配置）',
    })
  } else {
    checks.push({
      id: 'adapter-manifest',
      title: '适配器清单',
      status: 'ok',
      message: '本地适配器清单与实时检测一致',
    })
  }

  const summary = { ok: 0, warn: 0, fail: 0 }
  for (const check of checks) summary[check.status] += 1

  return {
    ok: summary.fail === 0,
    profile,
    dshHome,
    summary,
    checks,
    adapters: adapterInfo.adapters,
    adapterManifest: {
      file: adapterInfo.manifestFile,
      present: adapterInfo.manifestPresent,
    },
    whitelist: whitelist
      ? {
          version: whitelist.version,
          readOnlyCount: whitelist.readOnlyCount,
          writeCount: whitelist.writeCount,
          allCount: whitelist.allCount,
        }
      : null,
    audit: auditInspection.result,
  }
}

function inspectAuditDirectory(dir, now, options = {}) {
  const direct = isWritableDirectory(dir)
  const file = path.join(dir, `${monthKey(now)}.jsonl`)
  const result = {
    dir,
    currentFile: file,
    exists: direct.exists,
    writable: direct.ok,
    existsCurrentFile: existsSync(file),
    fileWritable: null,
    entries: null,
    lastEntrySuspiciousKeys: [],
    fromConfig: Boolean(options.fromConfig),
  }

  if (direct.ok) {
    if (existsSync(file)) {
      try {
        accessSync(file, constants.W_OK)
        result.fileWritable = true
      } catch (error) {
        result.fileWritable = false
        result.fileError = error?.message || String(error)
      }
      try {
        const content = readFileSync(file, 'utf8')
        const lines = content.split(/\r?\n/).filter((line) => line.trim())
        result.entries = lines.length
        if (lines.length > 0) {
          const suspicious = new Set()
          for (const line of lines) {
            let parsed
            try {
              parsed = JSON.parse(line)
            } catch {
              suspicious.add('<unparseable>')
              continue
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              suspicious.add('<unparseable>')
              continue
            }
            for (const key of Object.keys(parsed)) {
              if (!ALLOWED_ENTRY_KEYS.has(key)) suspicious.add(key)
            }
          }
          result.lastEntrySuspiciousKeys = [...suspicious]
        }
      } catch (error) {
        result.readError = error?.message || String(error)
      }
    }
    return { status: 'ok', result }
  }

  const parent = findExistingParent(dir)
  const parentWritable = parent ? isWritableDirectory(parent) : { ok: false }
  if (!direct.exists && parentWritable.ok) {
    return { status: 'ok', result: { ...result, pendingCreation: true } }
  }
  return {
    status: 'fail',
    result: { ...result, error: direct.error },
    fix: `确认 ${dir} 可写（当前用户需要写权限），或在插件配置中修改 audit.dir`,
  }
}

export const PROBE_CASES = Object.freeze([
  {
    title: '入口指针与只读链路',
    prompt: '读一下 hunyi/core，确认浑仪入口指针已生效',
    expect: 'agent 按需加载 MemPalace 工具并读到 hunyi/core；只读调用应直接放行，本地审计新增记录。',
  },
  {
    title: '写门禁确认链路',
    prompt: '请先在 hunyi/log 预览要追加的一条测试摘要，不要直接写入；我确认后再写。',
    expect: 'agent 先展示预览；mempalace_update_drawer 调用弹出确认（dsh / OpenCode ask，思源 confirm），拒绝时不写入。',
  },
  {
    title: '规则渐进展开与帮助',
    prompt: '浑仪帮助：列出当前能力、共享 skill 与常用命令示例，不要写入任何内容。',
    expect: '只读 hunyi/core，按索引说明能力；不复制全部规则正文，不写入 MemPalace。',
  },
  {
    title: '周回顾与审计导入',
    prompt: '周回顾：先汇总最近 7 天本地审计与项目状态，给出结论草稿，等我确认后再写入。',
    expect: '只读取本地 JSONL 元数据与 hunyi/projects；先预览再确认写入 hunyi/log 与 hunyi/review。',
  },
])

export function renderProbeCases() {
  const lines = ['浑仪验证用例（复制到新会话；不会自动开新会话）', '']
  PROBE_CASES.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.title}`)
    lines.push(`   提示词：${item.prompt}`)
    lines.push(`   预期：${item.expect}`)
    lines.push('')
  })
  lines.push('提示：较新会话才会带上更新后的入口指针；OpenCode 可用 /hunyi 斜杠命令。')
  return lines.join('\n')
}

export function formatDoctorReport(report) {
  const label = { ok: '正常', warn: '盲区', fail: '异常' }
  const lines = []
  lines.push(`浑仪 doctor（profile: ${report.profile}）`)
  lines.push('')
  for (const check of report.checks) {
    lines.push(`[${label[check.status] || check.status}] ${check.title}：${check.message}`)
    if (check.fix) lines.push(`       修复：${check.fix}`)
  }
  lines.push('')
  lines.push('适配器清单与能力声明：')
  for (const adapter of report.adapters) {
    const caps = adapter.capabilities.length > 0 ? adapter.capabilities.join(' + ') : '无（只读素材/人工查询）'
    const pending = adapter.pending?.length ? `；待验证：${adapter.pending.join(', ')}` : ''
    const version = adapter.version ? ` ${adapter.version}` : ''
    lines.push(`  - ${adapter.name}${version} [${adapter.status}] 能力：${caps}${pending}`)
    if (adapter.notes) lines.push(`      ${adapter.notes}`)
  }
  if (report.adapterManifest?.present) {
    lines.push(`  适配器清单文件：${report.adapterManifest.file}`)
  }
  lines.push('')
  lines.push(
    `汇总：正常 ${report.summary.ok} / 异常 ${report.summary.fail} / 盲区 ${report.summary.warn}`,
  )
  return lines.join('\n')
}
