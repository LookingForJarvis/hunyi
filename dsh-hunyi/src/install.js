/**
 * hunyi install：从零一条命令完成安装。
 * 顺序：检查前置 → 安装 MemPalace（如缺失）→ 启动本机 HTTP hub（如未运行）
 *      → 标准命令安装 dsh 插件 → 只补缺失的 hunyi/* 种子 → doctor 验证。
 * 所有修改在预览并得到确认后执行；不启动第二个写者，不覆盖已有语义数据。
 */
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { confirmAction } from './confirm.js'
import { formatDoctorReport, runDoctor } from './doctor.js'
import { checkHubHealth, createHubClient } from './hub.js'
import { isLoopbackHostname } from './hub-policy.js'
import { inspectHunyiKeys, planSeedChanges, runSeedStage, writeReceipt } from './init.js'
import {
  findDshCli,
  hunyiStateDir,
  hubUrls,
  readDshVersion,
  resolveDshHome,
} from './paths.js'
import { loadSeeds } from './seeds.js'
import { formatWriterInspection, inspectMemPalaceWriters } from './writers.js'

export const MEMPALACE_SPEC = 'mempalace>=3.12.0,<3.13'
export const HUB_LAUNCHD_LABEL = 'com.hunyi.mempalace-hub'
const PACKAGE_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

export class InstallError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'InstallError'
  }
}

function isExecutable(file) {
  try {
    const stat = statSync(file)
    if (!stat.isFile() && !stat.isSymbolicLink()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function searchPath(binary, env, extra = []) {
  const seen = new Set()
  const candidates = [...extra]
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, binary))
  }
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    if (isExecutable(candidate)) return path.resolve(candidate)
  }
  return null
}

export function resolveHome(env = process.env) {
  const value = env.HOME && String(env.HOME).trim()
  return value ? path.resolve(value) : os.homedir()
}

export function findUv(env = process.env) {
  if (env.HUNYI_UV_BIN && isExecutable(env.HUNYI_UV_BIN)) return path.resolve(env.HUNYI_UV_BIN)
  const home = resolveHome(env)
  return searchPath('uv', env, [
    '/opt/homebrew/bin/uv',
    '/usr/local/bin/uv',
    path.join(home, '.local', 'bin', 'uv'),
    path.join(home, '.cargo', 'bin', 'uv'),
  ])
}

export function findBrew(env = process.env) {
  if (env.HUNYI_BREW_BIN && isExecutable(env.HUNYI_BREW_BIN)) return path.resolve(env.HUNYI_BREW_BIN)
  return searchPath('brew', env, ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'])
}

export function findMemPalaceCli(env = process.env, options = {}) {
  if (env.HUNYI_MEMPALACE_BIN && isExecutable(env.HUNYI_MEMPALACE_BIN)) {
    return path.resolve(env.HUNYI_MEMPALACE_BIN)
  }
  const home = resolveHome(env)
  const extra = [path.join(home, '.local', 'bin', 'mempalace')]
  if (env.UV_TOOL_BIN_DIR) extra.unshift(path.join(env.UV_TOOL_BIN_DIR, 'mempalace'))
  const direct = searchPath('mempalace', env, extra)
  if (direct) return direct

  const uvCli = options.uvCli === undefined ? findUv(env) : options.uvCli
  if (uvCli) {
    try {
      const result = spawnSync(uvCli, ['tool', 'dir', '--bin'], {
        encoding: 'utf8',
        env,
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      if (result.status === 0) {
        const binDir = String(result.stdout || '').trim().split(/\r?\n/).pop()
        if (binDir) {
          const candidate = path.join(binDir, 'mempalace')
          if (isExecutable(candidate)) return path.resolve(candidate)
        }
      }
    } catch {
      // ignore discovery failure
    }
  }
  return null
}

function runSync(command, args, options = {}) {
  const timeout = options.timeout ?? 300000
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: options.env,
    cwd: options.cwd,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    ok: result.status === 0 && !result.error,
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error ? result.error.message : null,
  }
}

function commandFailure(result) {
  const detail = String(result.stderr || result.stdout || result.error || '').trim()
  const lines = detail.split(/\r?\n/).filter(Boolean)
  return lines.slice(-12).join('\n')
}

function formatCommand(command, args) {
  return [command, ...args]
    .map((part) => (/[\s"'$`\\]/.test(String(part)) ? JSON.stringify(String(part)) : String(part)))
    .join(' ')
}

export function parseLocalHubUrl(baseUrl) {
  let url
  try {
    url = new URL(String(baseUrl))
  } catch {
    throw new InstallError(`hub 地址无效：${baseUrl}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new InstallError(`hub 地址必须是 http(s)：${baseUrl}`)
  }
  if (url.username || url.password) {
    throw new InstallError('hub 地址不能内嵌凭据；请使用认证令牌')
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw new InstallError(`hunyi install 只支持本机 loopback hub（当前：${url.hostname}）`)
  }
  const host = url.hostname === 'localhost' ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new InstallError(`hub 端口无效：${url.port}`)
  }
  return { host, port, base: url.origin }
}

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function buildLaunchAgentPlist({ label = HUB_LAUNCHD_LABEL, mempalaceCli, host, port, env = process.env }) {
  const home = resolveHome(env)
  const logDir = path.join(home, '.mempalace', 'logs')
  const binDir = path.dirname(mempalaceCli)
  const pathValue = [
    binDir,
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
    .filter((item, index, all) => item && all.indexOf(item) === index)
    .join(':')

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(mempalaceCli)}</string>
    <string>serve</string>
    <string>--host</string>
    <string>${xmlEscape(host)}</string>
    <string>--port</string>
    <string>${xmlEscape(port)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MEMPALACE_MCP_IDLE_HOURS</key>
    <string>0</string>
    <key>PATH</key>
    <string>${xmlEscape(pathValue)}</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(home)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(path.join(logDir, 'hub.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(path.join(logDir, 'hub.err.log'))}</string>
</dict>
</plist>
`
}

export function findExistingHubPlist(env = process.env) {
  if (process.platform !== 'darwin') return null
  const dir = path.join(resolveHome(env), 'Library', 'LaunchAgents')
  if (!existsSync(dir)) return null
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  const candidates = names
    .filter((name) => /mempalace.*hub.*\.plist$/i.test(name) || /hunyi.*mempalace.*\.plist$/i.test(name))
    .sort()
  for (const name of candidates) {
    const file = path.join(dir, name)
    try {
      const content = readFileSync(file, 'utf8')
      if (!/\bserve\b/.test(content)) continue
      return { path: file, label: name.replace(/\.plist$/i, '') }
    } catch {
      // ignore unreadable candidate
    }
  }
  return null
}

export async function waitForHealth({ healthUrl, timeoutMs = 45000, intervalMs = 400, fetchImpl = globalThis.fetch, env = process.env }) {
  const deadline = Date.now() + timeoutMs
  let last = { ok: false, error: '尚未检查' }
  while (Date.now() < deadline) {
    last = await checkHubHealth({ healthUrl, timeoutMs: 1200, fetchImpl, env })
    if (last.ok) return last
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return last
}

function readTail(file, maxLines = 12) {
  try {
    if (!existsSync(file)) return ''
    const content = readFileSync(file, 'utf8')
    return content.split(/\r?\n/).filter(Boolean).slice(-maxLines).join('\n')
  } catch {
    return ''
  }
}

export function checkCliSymlink(env = process.env, packageDir = PACKAGE_DIR) {
  const repoRoot = path.resolve(packageDir, '..')
  const cliEntry = path.join(repoRoot, 'bin', 'hunyi')
  if (!existsSync(cliEntry)) return { shouldLink: false, reason: '未找到仓库 bin/hunyi' }
  const localBin = path.join(resolveHome(env), '.local', 'bin')
  const pathDirs = String(env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((item) => path.resolve(item))
  if (!pathDirs.includes(path.resolve(localBin))) {
    return { shouldLink: false, reason: `${localBin} 不在 PATH 中` }
  }
  const target = path.join(localBin, 'hunyi')
  try {
    const stat = lstatSync(target)
    if (stat.isSymbolicLink()) {
      const link = path.resolve(path.dirname(target), readlinkSync(target))
      if (link === cliEntry) return { shouldLink: false, already: true, target, cliEntry }
    }
    return { shouldLink: false, reason: `${target} 已存在且不是指向本仓库的链接` }
  } catch {
    // 不存在，可以创建
  }
  return { shouldLink: true, target, cliEntry, localBin }
}

/**
 * 预检并生成安装计划（只读，不修改任何文件或服务）。
 */
export async function preflightInstall(options = {}) {
  const env = options.env || process.env
  const profile = options.profile || 'desktop'
  const packageDir = options.packageDir || PACKAGE_DIR
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const dshHome = options.dshHome ? path.resolve(options.dshHome) : resolveDshHome(env)
  const hub = options.hubUrl
    ? {
        base: String(options.hubUrl).replace(/\/+$/, ''),
        mcpUrl: `${String(options.hubUrl).replace(/\/+$/, '')}/mcp`,
        healthUrl: `${String(options.hubUrl).replace(/\/+$/, '')}/healthz`,
      }
    : hubUrls(env)
  const local = parseLocalHubUrl(hub.base)

  const dshCli = options.dshCli !== undefined ? options.dshCli : findDshCli(env)
  const dshVersion = dshCli ? (options.dshVersion ?? readDshVersion(dshCli, { ...env, DSH_HOME: dshHome })) : null
  const mempalaceCli = options.mempalaceCli !== undefined
    ? options.mempalaceCli
    : findMemPalaceCli(env)
  const uvCli = options.uvCli !== undefined ? options.uvCli : findUv(env)
  const brewCli = options.brewCli !== undefined ? options.brewCli : findBrew(env)
  const health = await checkHubHealth({ healthUrl: hub.healthUrl, timeoutMs: 1500, fetchImpl, env })

  const errors = []
  if (!dshCli) {
    errors.push('未找到 dsh CLI：请先安装 DeepSeek Harness 桌面端，或设置 HUNYI_DSH_BIN/DSH_BIN')
  }
  if (!health.ok && !mempalaceCli && !uvCli && !brewCli) {
    errors.push('未找到 MemPalace，也没有可用的 uv 或 Homebrew 来自动安装（请先安装 uv 后重试）')
  }
  const writers = options.writerInspection || inspectMemPalaceWriters({ env })
  if (writers.available !== false && (writers.hubCount > 1 || writers.stdioCount > 0)) {
    errors.push(`检测到多个 MemPalace 写者：${formatWriterInspection(writers)}；请只保留一个本机 HTTP hub`)
  }

  let seedPlan = null
  let seedError = null
  if (health.ok) {
    try {
      const client = createHubClient({
        mcpUrl: hub.mcpUrl,
        healthUrl: hub.healthUrl,
        timeoutMs: options.readTimeoutMs ?? 8000,
        fetchImpl,
        env,
      })
      const inspection = await inspectHunyiKeys(client)
      seedPlan = planSeedChanges(inspection, loadSeeds())
    } catch (error) {
      seedError = error?.message || String(error)
      errors.push(`hub 健康但无法读取 hunyi/* 抽屉：${seedError}`)
    }
  }

  const needsUvInstall = !mempalaceCli && !uvCli && Boolean(brewCli)
  const needsMempalaceInstall = !mempalaceCli
  const needsHubStart = !health.ok
  const cliLink = checkCliSymlink(env, packageDir)

  const steps = []
  if (needsUvInstall) {
    steps.push({ id: 'uv', description: `通过 Homebrew 安装 uv（${formatCommand(brewCli, ['install', 'uv'])}）` })
  }
  if (needsMempalaceInstall) {
    steps.push({
      id: 'mempalace',
      description: `通过 uv 安装 MemPalace（uv tool install "${MEMPALACE_SPEC}"）`,
    })
  }
  if (needsHubStart) {
    if (process.platform === 'darwin') {
      const existing = options.existingHubPlist !== undefined ? options.existingHubPlist : findExistingHubPlist(env)
      steps.push({
        id: 'hub',
        description: existing
          ? `加载/重启已有 LaunchAgent ${existing.label}（${existing.path}），启动本机 hub ${hub.base}`
          : `写入 LaunchAgent 并启动本机 MemPalace HTTP hub（${hub.base}，单写者，开机自启）`,
      })
    } else {
      steps.push({ id: 'hub', description: `后台启动本机 MemPalace HTTP hub（${hub.base}，单写者）` })
    }
  }
  steps.push({
    id: 'plugin',
    description: `使用 dsh 标准命令安装插件：${formatCommand(dshCli || 'dsh', ['plugin', '--profile', profile, 'add', packageDir])}`,
  })
  if (cliLink.shouldLink) {
    steps.push({ id: 'cli-link', description: `将 hunyi 命令链接到 ${cliLink.target}` })
  }
  if (health.ok && seedPlan) {
    if (seedPlan.missing.length > 0) {
      steps.push({
        id: 'seed',
        description: `写入 ${seedPlan.missing.length} 个缺失的 hunyi/* 种子 key（${seedPlan.missing.map((item) => item.key).join('、')}）；已有 key 不覆盖`,
      })
    } else {
      steps.push({ id: 'seed', description: '全部 hunyi/* 种子 key 已存在，无需写入' })
    }
  } else if (needsHubStart) {
    const seeds = loadSeeds()
    steps.push({
      id: 'seed',
      description: `hub 就绪后扫描 wing_hunyi，只写入缺失的种子 key（共 ${seeds.length} 个候选：${seeds.map((item) => item.key).join('、')}）`,
    })
  }
  steps.push({ id: 'doctor', description: `运行 hunyi doctor --profile ${profile} 做只读验证` })

  return {
    env,
    profile,
    packageDir,
    dshHome,
    dshCli,
    dshVersion,
    mempalaceCli,
    uvCli,
    brewCli,
    hub: { ...hub, ...local },
    health,
    seedPlan,
    seedError,
    needsUvInstall,
    needsMempalaceInstall,
    needsHubStart,
    cliLink,
    steps,
    errors,
    mempalaceSpec: MEMPALACE_SPEC,
  }
}

export function formatInstallPlan(plan) {
  const lines = []
  lines.push(`浑仪安装计划（profile: ${plan.profile}）`)
  lines.push('')
  lines.push(`- dsh CLI：${plan.dshCli ? `${plan.dshCli}${plan.dshVersion ? `（${plan.dshVersion}）` : ''}` : '未找到'}`)
  lines.push(`- MemPalace：${plan.mempalaceCli || '未安装（将自动安装）'}`)
  lines.push(`- MemPalace hub：${plan.hub.base}（${plan.health.ok ? '运行中' : '未运行，将启动本机单写者'}）`)
  lines.push(`- dsh profile：${plan.profile}（标准命令安装/更新插件）`)
  if (plan.health.ok && plan.seedPlan) {
    lines.push(
      `- hunyi/* 种子：已存在 ${plan.seedPlan.present.length} 个，缺失 ${plan.seedPlan.missing.length} 个`,
    )
  } else if (plan.needsHubStart) {
    lines.push('- hunyi/* 种子：hub 启动后检查，只补缺失')
  }
  if (plan.cliLink?.already) lines.push(`- hunyi 命令：已链接到 ${plan.cliLink.target}`)
  lines.push('')
  lines.push('将要执行：')
  for (const [index, step] of plan.steps.entries()) {
    lines.push(`  ${index + 1}. ${step.description}`)
  }
  if (plan.errors.length > 0) {
    lines.push('')
    lines.push('前置检查未通过：')
    for (const error of plan.errors) lines.push(`  - ${error}`)
  }
  return lines.join('\n')
}

function launchctlUid() {
  return typeof process.getuid === 'function' ? process.getuid() : 0
}

export function startHubService(options) {
  const { plan, env, stdout, actions } = options
  const run = options.runCommand || runSync
  const home = resolveHome(env)

  if (process.platform !== 'darwin') {
    const logDir = path.join(home, '.mempalace', 'logs')
    mkdirSync(logDir, { recursive: true })
    const logFile = path.join(logDir, 'hub.log')
    const fd = openSync(logFile, 'a')
    const child = spawn(plan.mempalaceCli, ['serve', '--host', plan.hub.host, '--port', String(plan.hub.port)], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { ...env, MEMPALACE_MCP_IDLE_HOURS: '0' },
    })
    child.unref()
    closeSync(fd)
    const pidFile = path.join(hunyiStateDir(plan.dshHome), 'mempalace-hub.pid')
    mkdirSync(path.dirname(pidFile), { recursive: true })
    writeFileSync(pidFile, `${child.pid}\n`, 'utf8')
    actions.push({ id: 'hub', type: 'detached-process', pid: child.pid })
    return
  }

  const existing = options.existingHubPlist !== undefined ? options.existingHubPlist : findExistingHubPlist(env)
  const label = existing?.label || HUB_LAUNCHD_LABEL
  const plistPath = existing?.path || path.join(home, 'Library', 'LaunchAgents', `${label}.plist`)
  const logDir = path.join(home, '.mempalace', 'logs')
  mkdirSync(logDir, { recursive: true })

  if (!existing || !existsSync(plistPath)) {
    mkdirSync(path.dirname(plistPath), { recursive: true })
    const content = buildLaunchAgentPlist({
      label,
      mempalaceCli: plan.mempalaceCli,
      host: plan.hub.host,
      port: plan.hub.port,
      env,
    })
    writeFileSync(plistPath, content, 'utf8')
    actions.push({ id: 'hub-plist', type: 'launch-agent-plist', path: plistPath, label })
  } else {
    actions.push({ id: 'hub-plist', type: 'reuse-launch-agent-plist', path: plistPath, label })
  }

  const launchctl = options.launchctl || '/bin/launchctl'
  const uid = launchctlUid()
  const service = `gui/${uid}/${label}`
  let loaded = options.runCommand
    ? { status: 1 }
    : run(launchctl, ['print', service], { env, timeout: 8000 })

  if (loaded.status === 0) {
    const bootout = run(launchctl, ['bootout', service], { env, timeout: 15000 })
    if (!bootout.ok) {
      // 可能已不存在，继续尝试 bootstrap。
    }
  }
  const boot = run(launchctl, ['bootstrap', `gui/${uid}`, plistPath], { env, timeout: 20000 })
  if (!boot.ok) {
    const kick = run(launchctl, ['kickstart', '-k', service], { env, timeout: 20000 })
    if (!kick.ok) {
      throw new InstallError(
        `启动 LaunchAgent 失败（${label}）：\n${commandFailure(boot)}\n${commandFailure(kick)}`.trim(),
      )
    }
  }
  actions.push({ id: 'hub', type: 'launch-agent', label, service, plist: plistPath })
}

export async function runInstall(options = {}) {
  const stdout = options.stdout || process.stdout
  const stderr = options.stderr || process.stderr
  const env = options.env || process.env
  const plan = options.plan || (await preflightInstall(options))
  const dryRun = Boolean(options.dryRun)
  const yes = Boolean(options.yes)
  const run = options.runCommand || runSync

  stdout.write(`${formatInstallPlan(plan)}\n`)

  if (plan.errors.length > 0) {
    return { ok: false, code: 1, plan, reason: 'preflight-failed' }
  }
  if (dryRun) {
    stdout.write('\n[dry-run] 未做任何修改。\n')
    return { ok: true, code: 0, dryRun: true, plan, reason: 'dry-run' }
  }
  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || process.stdout,
    }))
    const accepted = await confirm('\n确认按以上计划执行安装？[y/N] ')
    if (!accepted) {
      stdout.write('未确认，已取消；没有做任何修改。\n')
      return { ok: false, code: 1, cancelled: true, plan, reason: 'cancelled' }
    }
  }

  const actions = []
  const fetchImpl = options.fetchImpl || globalThis.fetch
  let uvCli = plan.uvCli
  let mempalaceCli = plan.mempalaceCli
  let hubHealthy = plan.health.ok

  if (plan.needsUvInstall) {
    stdout.write('\n正在通过 Homebrew 安装 uv ...\n')
    const result = run(plan.brewCli, ['install', 'uv'], { env, timeout: 600000 })
    if (!result.ok) throw new InstallError(`安装 uv 失败：\n${commandFailure(result)}`)
    uvCli = options.findUv ? options.findUv(env) : findUv(env)
    if (!uvCli) throw new InstallError('uv 安装完成但未在 PATH/常见目录中找到')
    actions.push({ id: 'uv', type: 'brew-install', command: 'brew install uv' })
  }

  if (!mempalaceCli) {
    if (!uvCli) throw new InstallError('未找到 uv，无法安装 MemPalace')
    stdout.write(`\n正在安装 MemPalace（uv tool install "${plan.mempalaceSpec}"）...\n`)
    const result = run(uvCli, ['tool', 'install', plan.mempalaceSpec], { env, timeout: 600000 })
    if (!result.ok) throw new InstallError(`安装 MemPalace 失败：\n${commandFailure(result)}`)
    mempalaceCli = options.findMemPalaceCli ? options.findMemPalaceCli(env, { uvCli }) : findMemPalaceCli(env, { uvCli })
    if (!mempalaceCli) {
      throw new InstallError('MemPalace 安装完成但未找到 mempalace 可执行文件；请检查 uv tool bin 目录是否在 PATH 中')
    }
    actions.push({ id: 'mempalace', type: 'uv-tool-install', spec: plan.mempalaceSpec, path: mempalaceCli })
  }

  if (!hubHealthy) {
    const recheck = await checkHubHealth({ healthUrl: plan.hub.healthUrl, timeoutMs: 1200, fetchImpl, env })
    if (recheck.ok) {
      hubHealthy = true
    } else {
      stdout.write(`\n正在启动本机 MemPalace HTTP hub（${plan.hub.base}）...\n`)
      startHubService({ plan: { ...plan, mempalaceCli }, env, stdout, actions, ...options.serviceDeps })
      const waitResult = options.waitForHealth
        ? await options.waitForHealth(plan)
        : await waitForHealth({
            healthUrl: plan.hub.healthUrl,
            timeoutMs: options.hubWaitMs ?? 45000,
            fetchImpl,
            env,
          })
      if (!waitResult.ok) {
        const logFile = path.join(resolveHome(env), '.mempalace', 'logs', 'hub.err.log')
        const tail = readTail(logFile)
        throw new InstallError(
          `MemPalace hub 启动后仍不可用（${plan.hub.healthUrl}）：${waitResult.error}${tail ? `\n${tail}` : ''}`,
        )
      }
      hubHealthy = true
      actions.push({ id: 'hub-start', type: 'started', url: plan.hub.base })
    }
  }

  if (plan.cliLink?.shouldLink) {
    try {
      mkdirSync(plan.cliLink.localBin, { recursive: true })
      symlinkSync(plan.cliLink.cliEntry, plan.cliLink.target)
      actions.push({ id: 'cli-link', type: 'symlink', path: plan.cliLink.target, target: plan.cliLink.cliEntry })
      stdout.write(`\n已链接 hunyi 命令：${plan.cliLink.target} -> ${plan.cliLink.cliEntry}\n`)
    } catch (error) {
      stdout.write(`\n提示：未创建 hunyi 命令链接（${error?.message || String(error)}），不影响插件使用。\n`)
    }
  }

  stdout.write(`\n正在使用标准命令安装 dsh 插件（profile: ${plan.profile}）...\n`)
  const pluginResult = run(
    plan.dshCli,
    ['plugin', '--profile', plan.profile, 'add', plan.packageDir],
    { env: { ...env, DSH_HOME: plan.dshHome }, timeout: 300000 },
  )
  if (!pluginResult.ok) {
    throw new InstallError(`dsh 插件安装失败：\n${commandFailure(pluginResult)}`)
  }
  actions.push({
    id: 'plugin',
    type: 'dsh-plugin-add',
    profile: plan.profile,
    packageDir: plan.packageDir,
  })
  stdout.write('dsh 插件安装完成；安装或更新后需要重启 dsh 桌面端。\n')

  const client = options.seedClient || createHubClient({
    mcpUrl: plan.hub.mcpUrl,
    healthUrl: plan.hub.healthUrl,
    timeoutMs: options.writeTimeoutMs ?? 600000,
    fetchImpl,
    env,
  })

  const seedStage = await runSeedStage({
    client,
    dshHome: plan.dshHome,
    yes: true,
    stdout,
    ...(options.input ? { input: options.input } : {}),
    ...(options.output ? { output: options.output } : {}),
    label: 'install-seed',
    receiptExtra: { profile: plan.profile, hubUrl: plan.hub.base },
    onProgress: options.onProgress || ((message) => stdout.write(`${message}\n`)),
    now: options.now,
  })

  let doctorReport
  if (options.runDoctor) {
    doctorReport = await options.runDoctor({ plan, env })
  } else {
    doctorReport = await runDoctor({
      env,
      profile: plan.profile,
      dshHome: plan.dshHome,
      dshCli: plan.dshCli,
      dshVersion: plan.dshVersion || undefined,
      fetchImpl,
      hubUrl: plan.hub.base,
    })
  }
  stdout.write('\n')
  stdout.write(`${formatDoctorReport(doctorReport)}\n`)

  const receipt = writeReceipt(
    plan.dshHome,
    'install',
    {
      kind: 'install',
      profile: plan.profile,
      packageDir: plan.packageDir,
      hubUrl: plan.hub.base,
      actions,
      seeded: seedStage.added,
      skippedExisting: seedStage.plan.present.map((item) => item.key),
      seedReceipt: seedStage.receipt,
      doctor: { ok: doctorReport.ok, summary: doctorReport.summary },
    },
    { now: options.now },
  )

  if (receipt) stdout.write(`\n安装回执：${receipt}\n`)
  if (!doctorReport.ok) {
    return { ok: false, code: 1, plan, actions, seedStage, doctorReport, receipt, reason: 'doctor-failed' }
  }
  stdout.write('\n安装完成。请重启 dsh 桌面端；之后可直接运行 hunyi doctor --profile ' + plan.profile + '\n')
  return { ok: true, code: 0, plan, actions, seedStage, doctorReport, receipt }
}
