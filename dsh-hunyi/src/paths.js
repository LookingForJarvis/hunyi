/**
 * 本地路径与 dsh 宿主探测。
 * 所有路径都基于 DSH_HOME 或用户 home 动态计算，不把个人目录写死进代码。
 */
import { accessSync, constants, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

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

export function hubBaseUrl(env = process.env, override) {
  const raw = String(override || env.HUNYI_HUB_URL || DEFAULT_HUB_URL).trim()
  return raw.replace(/\/+$/, '')
}

export function hubUrls(env = process.env, override) {
  const base = hubBaseUrl(env, override)
  return { base, mcpUrl: `${base}/mcp`, healthUrl: `${base}/healthz` }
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
