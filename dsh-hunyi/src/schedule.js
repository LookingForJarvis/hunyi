/**
 * hunyi schedule：在 macOS 上用 LaunchAgent 定时运行浑仪任务（默认每周回顾）。
 * 只写本机 LaunchAgent 与 state 备份；不修改 MemPalace 规则，不启动第二个 MemPalace 写者。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { confirmAction } from './confirm.js'
import { atomicWriteFile, ensurePrivateDir, uniqueBackupPath, writePrivateFile } from './fs-util.js'
import { writeReceipt } from './init.js'
import { hunyiStateDir, resolveDshHome } from './paths.js'

export class ScheduleError extends Error {
  constructor(message, options = {}) {
    super(message, options)
    this.name = 'ScheduleError'
  }
}

function resolveDefaultBin() {
  const candidates = [
    fileURLToPath(new URL('../bin/hunyi.mjs', import.meta.url)),
    fileURLToPath(new URL('../../bin/hunyi', import.meta.url)),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

export const SCHEDULE_JOBS = Object.freeze({
  review: Object.freeze({
    label: 'com.hunyi.review',
    title: '浑仪周回顾（review）',
    args: (options = {}) => ['review', '--yes', '--days', String(options.days ?? 7)],
  }),
  dashboard: Object.freeze({
    label: 'com.hunyi.dashboard',
    title: '浑仪看板（dashboard）',
    args: () => ['dashboard'],
  }),
})

function homeDir(env = process.env) {
  const value = env.HOME && String(env.HOME).trim()
  if (value) return path.resolve(value)
  return os.homedir()
}

export function xmlEscape(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function validateInteger(name, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ScheduleError(`${name} 必须是 ${min}–${max} 的整数`)
  }
}

export function schedulePlistPath(home, label) {
  return path.join(home, 'Library', 'LaunchAgents', `${label}.plist`)
}

export function buildSchedulePlist(plan) {
  const args = plan.programArguments.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n')
  const envEntries = Object.entries(plan.environment || {})
    .map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`)
    .join('\n')
  const calendar = Object.entries(plan.calendar)
    .map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <integer>${value}</integer>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(plan.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries}
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
${calendar}
  </dict>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(plan.workingDirectory)}</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(plan.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(plan.stderrPath)}</string>
  <key>RunAtLoad</key>
  <false/>
</dict>
</plist>
`
}

/**
 * 生成 LaunchAgent 计划（纯函数，不写文件）。
 */
export function planSchedule(options = {}) {
  const env = options.env || process.env
  const home = options.homeDir || homeDir(env)
  const dshHome = options.dshHome || resolveDshHome(env)
  const jobName = options.job || 'review'
  const job = SCHEDULE_JOBS[jobName]
  if (!job) throw new ScheduleError(`未知定时任务：${jobName}（可选 review / dashboard）`)
  const weekday = options.weekday ?? 0
  const hour = options.hour ?? 20
  const minute = options.minute ?? 0
  const days = options.days ?? 7
  validateInteger('--weekday', weekday, 0, 6)
  validateInteger('--hour', hour, 0, 23)
  validateInteger('--minute', minute, 0, 59)
  validateInteger('--days', days, 1, 365)
  const nodePath = options.nodePath || process.execPath
  const binPath = options.binPath || resolveDefaultBin()
  if (!options.binPath && !existsSync(binPath)) {
    throw new ScheduleError(`找不到 hunyi 可执行入口：${binPath}；请用 --output/--bin 指定或从安装目录运行`)
  }
  const args = job.args({ days })
  const logDir = path.join(hunyiStateDir(dshHome), 'schedule', 'logs')
  const environment = {
    DSH_HOME: dshHome,
    HOME: home,
    PATH: env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
  }
  if (env.HUNYI_HUB_URL && String(env.HUNYI_HUB_URL).trim()) {
    environment.HUNYI_HUB_URL = String(env.HUNYI_HUB_URL).trim()
  }
  if (env.HUNYI_AUDIT_DIR && String(env.HUNYI_AUDIT_DIR).trim()) {
    environment.HUNYI_AUDIT_DIR = String(env.HUNYI_AUDIT_DIR).trim()
  }
  const plan = {
    job: jobName,
    title: job.title,
    label: job.label,
    plistPath: schedulePlistPath(home, job.label),
    logDir,
    stdoutPath: path.join(logDir, `${jobName}.out.log`),
    stderrPath: path.join(logDir, `${jobName}.err.log`),
    workingDirectory: path.dirname(binPath),
    calendar: { Weekday: weekday, Hour: hour, Minute: minute },
    schedule: { weekday, hour, minute },
    days,
    programArguments: [nodePath, binPath, ...args],
    environment,
    command: `${nodePath} ${binPath} ${args.join(' ')}`,
  }
  plan.content = buildSchedulePlist(plan)
  return plan
}

function defaultRunner(args) {
  return spawnSync('launchctl', args, { encoding: 'utf8', timeout: 15000 })
}

function uid() {
  return typeof process.getuid === 'function' ? process.getuid() : 501
}

function launchctlOutcome(result) {
  if (!result) return { ok: false, error: 'launchctl 无返回' }
  if (result.error) return { ok: false, error: result.error.message || String(result.error) }
  if (typeof result.status === 'number' && result.status !== 0) {
    return { ok: false, error: (result.stderr || result.stdout || `退出码 ${result.status}`).trim() }
  }
  return { ok: true, stdout: String(result.stdout || '').trim() }
}

function ensureMacPlatform(options) {
  const platform = options.platform || process.platform
  if (platform !== 'darwin') {
    throw new ScheduleError('hunyi schedule 目前只支持 macOS LaunchAgent')
  }
}

function backupPlist(dshHome, plistPath, now) {
  const dir = path.join(hunyiStateDir(dshHome), 'backups', 'schedule')
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const file = uniqueBackupPath(dir, `${path.basename(plistPath)}.${stamp}`, '.bak')
  return writePrivateFile(file, readFileSync(plistPath, 'utf8'))
}

export async function installSchedule(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  const now = options.now || new Date()
  const dryRun = Boolean(options.dryRun)
  const yes = Boolean(options.yes)
  ensureMacPlatform(options)
  const plan = planSchedule({ ...options, env, dshHome })
  const existed = existsSync(plan.plistPath)

  stdout.write(`${plan.title}\n`)
  stdout.write(`LaunchAgent：${plan.plistPath}\n`)
  stdout.write(`计划：每周 ${['日', '一', '二', '三', '四', '五', '六'][plan.schedule.weekday]} ${String(plan.schedule.hour).padStart(2, '0')}:${String(plan.schedule.minute).padStart(2, '0')}\n`)
  stdout.write(`执行：${plan.command}\n`)
  stdout.write(`日志：${plan.stdoutPath}\n`)
  if (existed) stdout.write('已存在同标签 LaunchAgent：将先备份再覆盖。\n')
  if (dryRun) {
    stdout.write('\n[dry-run] 未写入 LaunchAgent，也未调用 launchctl。\n')
    return { ok: true, code: 0, dryRun: true, changed: false, plan }
  }
  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || process.stdout,
    }))
    const accepted = await confirm('\n确认安装以上定时任务？（每周自动运行，仅做确定性汇总/渲染）[y/N] ')
    if (!accepted) {
      stdout.write('未确认，已取消；没有写入任何文件。\n')
      return { ok: false, code: 1, cancelled: true, changed: false, plan }
    }
  }

  ensurePrivateDir(plan.logDir)
  for (const logFile of [plan.stdoutPath, plan.stderrPath]) {
    if (logFile && !existsSync(logFile)) writePrivateFile(logFile, '')
  }
  mkdirSync(path.dirname(plan.plistPath), { recursive: true })
  let backup = null
  if (existed) backup = backupPlist(dshHome, plan.plistPath, now)
  atomicWriteFile(plan.plistPath, plan.content, { mode: 0o644 })

  const runner = options.launchctlRunner || defaultRunner
  const domain = `gui/${uid()}`
  runner(['bootout', `${domain}/${plan.label}`])
  const bootstrapped = launchctlOutcome(runner(['bootstrap', domain, plan.plistPath]))
  if (!bootstrapped.ok) {
    let restored = false
    let restoreNote = ''
    let removedNew = false
    if (backup) {
      try {
        atomicWriteFile(plan.plistPath, readFileSync(backup, 'utf8'), { mode: 0o644 })
        const reloaded = launchctlOutcome(runner(['bootstrap', domain, plan.plistPath]))
        restored = reloaded.ok
        restoreNote = restored
          ? '（已恢复旧 plist 并重新加载）'
          : `（旧 plist 已恢复，但重新加载失败：${reloaded.error}）`
      } catch (error) {
        restoreNote = `（恢复旧 plist 失败：${error?.message || String(error)}）`
      }
    } else {
      try {
        if (existsSync(plan.plistPath)) {
          unlinkSync(plan.plistPath)
          removedNew = true
        }
      } catch {
        // best effort cleanup
      }
      restoreNote = removedNew ? '（已清理新写入的 plist）' : ''
    }
    const failedReceipt = writeReceipt(
      dshHome,
      'schedule-install-failed',
      {
        kind: 'schedule-install',
        status: 'failed',
        job: plan.job,
        label: plan.label,
        plistPath: plan.plistPath,
        error: bootstrapped.error,
        backup,
        restored,
        removedNewPlist: removedNew,
      },
      { now },
    )
    throw new ScheduleError(
      `LaunchAgent 写入 ${plan.plistPath} 后 launchctl bootstrap 失败：${bootstrapped.error}${restoreNote}；失败回执：${failedReceipt || '写入失败'}`,
    )
  }
  const receipt = writeReceipt(
    dshHome,
    'schedule-install',
    {
      kind: 'schedule-install',
      job: plan.job,
      label: plan.label,
      plistPath: plan.plistPath,
      schedule: plan.schedule,
      days: plan.job === 'review' ? plan.days : undefined,
      backup,
      command: plan.programArguments,
    },
    { now },
  )
  stdout.write(`\n已安装并加载 LaunchAgent：${plan.plistPath}\n`)
  if (backup) stdout.write(`备份：${backup}\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  return { ok: true, code: 0, changed: true, plan, backup, receipt }
}

export async function removeSchedule(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  const now = options.now || new Date()
  const dryRun = Boolean(options.dryRun)
  const yes = Boolean(options.yes)
  ensureMacPlatform(options)
  const plan = planSchedule({ ...options, env, dshHome })
  if (!existsSync(plan.plistPath)) {
    stdout.write(`未安装：${plan.plistPath}\n`)
    return { ok: true, code: 0, changed: false, plan }
  }
  stdout.write(`将移除 LaunchAgent：${plan.plistPath}\n`)
  if (dryRun) {
    stdout.write('\n[dry-run] 未移除任何文件，也未调用 launchctl。\n')
    return { ok: true, code: 0, dryRun: true, changed: false, plan }
  }
  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || process.stdout,
    }))
    const accepted = await confirm('\n确认移除以上定时任务？[y/N] ')
    if (!accepted) {
      stdout.write('未确认，已取消；没有移除任何文件。\n')
      return { ok: false, code: 1, cancelled: true, changed: false, plan }
    }
  }
  const runner = options.launchctlRunner || defaultRunner
  const domain = `gui/${uid()}`
  const bootedOut = launchctlOutcome(runner(['bootout', `${domain}/${plan.label}`]))
  if (!bootedOut.ok) {
    const failedReceipt = writeReceipt(
      dshHome,
      'schedule-remove-failed',
      {
        kind: 'schedule-remove',
        status: 'failed',
        job: plan.job,
        label: plan.label,
        plistPath: plan.plistPath,
        error: bootedOut.error,
      },
      { now },
    )
    throw new ScheduleError(
      `launchctl bootout 失败，未移除 ${plan.plistPath}：${bootedOut.error}；失败回执：${failedReceipt || '写入失败'}`,
    )
  }
  const backup = backupPlist(dshHome, plan.plistPath, now)
  unlinkSync(plan.plistPath)
  const receipt = writeReceipt(
    dshHome,
    'schedule-remove',
    { kind: 'schedule-remove', job: plan.job, label: plan.label, plistPath: plan.plistPath, backup },
    { now },
  )
  stdout.write(`\n已移除 LaunchAgent：${plan.plistPath}\n`)
  stdout.write(`备份：${backup}\n`)
  if (receipt) stdout.write(`回执：${receipt}\n`)
  return { ok: true, code: 0, changed: true, plan, backup, receipt }
}

export async function statusSchedule(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const dshHome = options.dshHome || resolveDshHome(env)
  ensureMacPlatform(options)
  const plan = planSchedule({ ...options, env, dshHome })
  const exists = existsSync(plan.plistPath)
  let loaded = false
  let launchctlDetail = ''
  if (exists) {
    const runner = options.launchctlRunner || defaultRunner
    const outcome = launchctlOutcome(runner(['print', `gui/${uid()}/${plan.label}`]))
    loaded = outcome.ok
    launchctlDetail = outcome.ok ? '' : outcome.error
  }
  stdout.write(`${plan.title}\n`)
  stdout.write(`LaunchAgent：${plan.plistPath}（${exists ? '已安装' : '未安装'}）\n`)
  stdout.write(`launchd：${loaded ? '已加载' : '未加载'}${launchctlDetail ? `（${launchctlDetail.split('\n')[0]}）` : ''}\n`)
  let matchesPlan = null
  if (exists) {
    try {
      matchesPlan = readFileSync(plan.plistPath, 'utf8').trim() === plan.content.trim()
    } catch {
      matchesPlan = false
    }
    stdout.write(`计划：每周 ${['日', '一', '二', '三', '四', '五', '六'][plan.schedule.weekday]} ${String(plan.schedule.hour).padStart(2, '0')}:${String(plan.schedule.minute).padStart(2, '0')}${matchesPlan === false ? '（与当前配置不一致，重新运行 hunyi schedule install 更新）' : ''}\n`)
    try {
      const stat = statSync(plan.plistPath)
      stdout.write(`文件修改时间：${stat.mtime.toISOString()}\n`)
    } catch {
      // ignore
    }
  }
  return { ok: true, code: 0, exists, loaded, matchesPlan, plan }
}
