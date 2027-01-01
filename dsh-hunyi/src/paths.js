/**
 * 本地路径与 dsh 宿主探测。
 * 所有路径都基于 DSH_HOME 或用户 home 动态计算，不把个人目录写死进代码。
 */
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { enforceHubUrlPolicy, hubAuthHeaders, hubPolicyFromEnv } from './hub-policy.js'

export const DEFAULT_PROFILE = 'hunyi'
export const DEFAULT_HUB_URL = 'http://127.0.0.1:8765'
export const MACOS_DSH_CLI = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'

export function resolveDshHome(env = process.env) {
  const configured = env.DSH_HOME && String(env.DSH_HOME).trim()
  return configured ? path.resolve(configured) : path.join(os.homedir(), '.dsh')
}

export function profileDir(dshHome, profile = DEFAULT_PROFILE) {
  return path.join(dshHome, 'profiles', profile)
}

export function hunyiStateDir(dshHome) {
  return path.join(dshHome, 'hunyi', 'state')
}

export function whitelistCachePath(dshHome) {
  return path.join(hunyiStateDir(dshHome), 'whitelist.json')
}

export function hunyiRootDir(dshHome) {
  return path.join(dshHome, 'hunyi')
}

export function defaultAuditDir(dshHome) {
  return path.join(dshHome, 'hunyi', 'logs')
}

export function auditDirFromConfig(dshHome, configuredDir) {
  const value = String(configuredDir ?? '').trim()
  if (!value) return defaultAuditDir(dshHome)
  const expanded = value.startsWith('$DSH_HOME')
    ? path.join(dshHome, value.slice('$DSH_HOME'.length).replace(/^[/\\]/, ''))
    : value
  return path.resolve(expanded)
}

/**
 * 统一解析审计目录：显式参数 > HUNYI_AUDIT_DIR > 插件配置 audit.dir > 默认目录。
 */
export function resolveAuditDir(options = {}) {
  const dshHome = options.dshHome || resolveDshHome(options.env)
  if (options.explicit) return path.resolve(String(options.explicit))
  const env = options.env || {}
  if (env.HUNYI_AUDIT_DIR && String(env.HUNYI_AUDIT_DIR).trim()) {
    return auditDirFromConfig(dshHome, env.HUNYI_AUDIT_DIR)
  }
  if (options.configured && String(options.configured).trim()) {
    return auditDirFromConfig(dshHome, options.configured)
  }
  return defaultAuditDir(dshHome)
}

/**
 * 从插件配置行（YAML 片段）解析 audit.dir；行内缩进与引号做宽松处理。
 */
export function parseAuditDirFromRow(raw) {
  const lines = String(raw || '').split(/\r?\n/)
  let auditIndent = null
  for (const line of lines) {
    const auditMatch = /^(\s*)audit:\s*$/.exec(line)
    if (auditMatch) {
      auditIndent = auditMatch[1].length
      continue
    }
    const dirMatch = /^(\s*)dir:\s*(['"]?)([^#'"\n]+)\2\s*(?:#.*)?$/.exec(line)
    if (dirMatch) {
      const indent = dirMatch[1].length
      if (auditIndent !== null && indent > auditIndent) {
        return dirMatch[3].trim()
      }
    }
    if (auditIndent !== null) {
      const nonEmpty = /^(\s*)\S/.exec(line)
      if (nonEmpty && nonEmpty[1].length <= auditIndent) auditIndent = null
    }
  }
  return null
}

function findPluginRowText(text, id = 'hunyi') {
  const lines = String(text || '').split(/\r?\n/)
  const starts = []
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(\s*)- id:\s*(['"]?)([A-Za-z0-9_.:-]+)\2\s*$/.exec(lines[i])
    if (match) starts.push({ index: i, indent: match[1].length, id: match[3] })
  }
  for (let i = 0; i < starts.length; i += 1) {
    if (starts[i].id !== id) continue
    let end = lines.length
    for (let j = i + 1; j < starts.length; j += 1) {
      if (starts[j].indent <= starts[i].indent) {
        end = starts[j].index
        break
      }
    }
    return lines.slice(starts[i].index, end).join('\n')
  }
  return null
}

/**
 * 从 profile 的 cordis.patch.yml（优先）或已安装插件包 patch 读取 audit.dir 配置。
 * 不启动 dsh 子进程，避免 CLI 命令变慢；用于让插件与 CLI 审计目录保持一致。
 */
export function configuredAuditDirFromProfile(options = {}) {
  const env = options.env || process.env
  const dshHome = options.dshHome || resolveDshHome(env)
  const profile = options.profile || DEFAULT_PROFILE
  const candidates = [
    path.join(profileDir(dshHome, profile), 'cordis.patch.yml'),
    path.join(profileDir(dshHome, profile), 'node_modules', 'dsh-hunyi', 'cordis.patch.yml'),
  ]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const row = findPluginRowText(readFileSync(file, 'utf8'), 'hunyi')
      const value = row ? parseAuditDirFromRow(row) : null
      if (value) return value
    } catch {
      // 读取失败时继续尝试下一个候选
    }
  }
  return null
}

/**
 * CLI 统一审计目录解析：显式 > HUNYI_AUDIT_DIR > 显式 configured > profile 插件 audit.dir > 默认。
 */
export function resolveAuditDirForCli(options = {}) {
  if (options.explicit) return path.resolve(String(options.explicit))
  const env = options.env || process.env
  if (env.HUNYI_AUDIT_DIR && String(env.HUNYI_AUDIT_DIR).trim()) {
    return auditDirFromConfig(options.dshHome || resolveDshHome(env), env.HUNYI_AUDIT_DIR)
  }
  const configured = options.configured !== undefined
    ? options.configured
    : (configuredAuditDirFromProfile(options) ||
        (options.profile === undefined || options.profile === DEFAULT_PROFILE
          ? configuredAuditDirFromProfile({ ...options, profile: 'desktop' })
          : null))
  return resolveAuditDir({
    env,
    dshHome: options.dshHome,
    explicit: null,
    configured,
  })
}

export function hubBaseUrl(env = process.env, override) {
  const raw = String(override || env.HUNYI_HUB_URL || DEFAULT_HUB_URL).trim()
  return raw.replace(/\/+$/, '')
}

export function hubUrls(env = process.env, override) {
  const base = hubBaseUrl(env, override)
  const policyOptions = hubPolicyFromEnv(env)
  const policy = enforceHubUrlPolicy(base, policyOptions, 'hub')
  const authHeaders = hubAuthHeaders({ token: policyOptions.token })
  return { base, mcpUrl: `${base}/mcp`, healthUrl: `${base}/healthz`, remote: policy.remote, authHeaders }
}

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 探测 dsh CLI：优先显式环境变量，其次 PATH，再尝试 macOS 桌面端内置 CLI。
 * @returns {string|null}
 */
export function findDshCli(env = process.env, platform = process.platform) {
  const explicit = [env.HUNYI_DSH_BIN, env.DSH_BIN].filter(Boolean)
  for (const candidate of explicit) {
    if (isExecutable(candidate)) return path.resolve(candidate)
  }

  const pathVar = String(env.PATH ?? '')
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'dsh')
    if (isExecutable(candidate)) return candidate
  }

  if (platform === 'darwin' && isExecutable(MACOS_DSH_CLI)) return MACOS_DSH_CLI
  return null
}

export function readDshVersion(dshCli, env = process.env) {
  if (!dshCli) return null
  try {
    const result = spawnSync(dshCli, ['-V'], {
      encoding: 'utf8',
      timeout: 10000,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (result.status !== 0) return null
    const version = String(result.stdout || '').trim().split(/\s+/).pop()
    return version || null
  } catch {
    return null
  }
}

export function runDumpConfig(dshCli, profile, dshHome, env = process.env) {
  if (!dshCli) return { ok: false, stdout: '', stderr: '未找到 dsh CLI' }
  const result = spawnSync(dshCli, ['--profile', profile, '--dump-config'], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...env, DSH_HOME: dshHome },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) return { ok: false, stdout: '', stderr: result.error.message }
  if (result.status !== 0) {
    return { ok: false, stdout: result.stdout || '', stderr: result.stderr || `退出码 ${result.status}` }
  }
  return { ok: true, stdout: result.stdout || '', stderr: result.stderr || '' }
}

export function pathExists(file) {
  return existsSync(file)
}
