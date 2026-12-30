/**
 * hunyi doctor --apply：根据 doctor 精确修复建议，经一次确认后修复受管适配器，
 * 并维护本地适配器清单（inventory）。所有写入复用 setup 的备份/读回/回执。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { AdapterError, opencodePaths, runSetupOpenCode } from './adapters.js'
import { confirmAction } from './confirm.js'
import { atomicWriteFile, uniqueBackupPath, writePrivateFile } from './fs-util.js'
import { formatDoctorReport, runDoctor } from './doctor.js'
import { writeReceipt } from './init.js'
import { hunyiRootDir, hunyiStateDir, profileDir } from './paths.js'
import { runSetupSiyuan, siyuanPaths } from './siyuan.js'

function captureStream() {
  return {
    text: '',
    write(chunk) {
      this.text += String(chunk)
      return true
    },
  }
}

function readJsonSafe(file) {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { __invalid: true }
  }
}

function adapterInventory(report, options = {}) {
  const env = options.env || process.env
  const profile = report.profile
  const dshHome = report.dshHome
  const opencode = options.opencodePaths || opencodePaths(env)
  const siyuan = options.siyuanPaths || siyuanPaths(env)
  return report.adapters.map((adapter) => {
    let adapterPath
    if (adapter.name === 'dsh') adapterPath = profileDir(dshHome, profile)
    else if (adapter.name === 'opencode') adapterPath = adapter.path || opencode.dir
    else if (adapter.name === 'siyuan') adapterPath = adapter.path || siyuan.agents || siyuan.workspace || null
    else if (adapter.path) adapterPath = adapter.path
    return {
      name: adapter.name,
      capabilities: [...(adapter.capabilities || [])],
      status: adapter.status,
      version: adapter.version ?? null,
      ...(adapterPath ? { path: adapterPath } : {}),
      notes: adapter.notes || '',
    }
  })
}

export function planAdapterManifest(report, options = {}) {
  const env = options.env || process.env
  const dshHome = report.dshHome
  const file = path.join(hunyiRootDir(dshHome), 'adapters.json')
  const existing = readJsonSafe(file)
  const existingCustom = existing && !existing.__invalid && Array.isArray(existing.adapters)
    ? existing.adapters
    : []
  const inventory = adapterInventory(report, { ...options, env })
  const now = options.now || new Date()
  const next = {
    version: 1,
    updatedAt: now.toISOString(),
    profile: report.profile,
    adapters: existingCustom,
    inventory,
  }
  const changed = !existing || existing.__invalid
    || JSON.stringify(existing.inventory || null) !== JSON.stringify(inventory)
    || existing.profile !== report.profile
    || existing.version !== 1
  return { file, existing, next, inventory, changed }
}

function writeManifest(plan, options = {}) {
  const dshHome = options.dshHome
  const now = options.now || new Date()
  let backup = null
  if (existsSync(plan.file)) {
    const dir = path.join(hunyiStateDir(dshHome), 'backups', 'doctor')
    const stamp = now.toISOString().replace(/[:.]/g, '-')
    backup = uniqueBackupPath(dir, `adapters.${stamp}`, '.json')
    writePrivateFile(backup, readFileSync(plan.file, 'utf8'))
  }
  atomicWriteFile(plan.file, `${JSON.stringify(plan.next, null, 2)}\n`, { mode: 0o600 })
  return backup
}

function checksFor(report, ids) {
  return ids.map((id) => report.checks.find((check) => check.id === id)).filter(Boolean)
}

function previewRepair(kind, run, options) {
  const previewOut = captureStream()
  const setupOptions = {
    ...options.setupOptions,
    dryRun: true,
    yes: false,
    stdout: previewOut,
  }
  return run(setupOptions).then(
    (result) => {
      const action = result.action || (result.changed ? 'apply' : 'unchanged')
      const wouldChange = result.wouldChange !== undefined
        ? Boolean(result.wouldChange)
        : action !== 'unchanged'
      return {
        kind,
        run,
        preview: previewOut.text,
        result,
        action,
        wouldChange,
      }
    },
    (error) => ({
      kind,
      run,
      skipped: true,
      reason: error?.message || String(error),
    }),
  )
}

/**
 * 运行 doctor --apply。返回 { ok, code, changed, report, actions, skipped, manifest, ... }。
 */
export async function runDoctorApply(options = {}) {
  const env = options.env || process.env
  const stdout = options.stdout || process.stdout
  const json = Boolean(options.json)
  const textOut = json ? captureStream() : stdout
  const finish = (payload) => {
    if (json) {
      stdout.write(`${JSON.stringify({
        ok: payload.ok,
        code: payload.code,
        changed: Boolean(payload.changed),
        dryRun: Boolean(payload.dryRun),
        cancelled: Boolean(payload.cancelled),
        repairs: (payload.repairs || []).map((item) => ({ kind: item.kind, action: item.action, changed: item.changed, backups: item.backups })),
        skipped: payload.skipped || [],
        manifest: payload.manifest
          ? { file: payload.manifest.file, changed: payload.manifest.changed, inventory: payload.manifest.inventory }
          : null,
        backups: payload.backups || [],
        receipt: payload.receipt || null,
        report: payload.report || null,
      }, null, 2)}\n`)
    }
    return payload
  }
  const dshHome = options.dshHome
  const now = options.now || new Date()
  const dryRun = Boolean(options.dryRun)
  const yes = Boolean(options.yes)

  const doctorOptions = {
    ...options,
    env,
    ...(dshHome ? { dshHome } : {}),
    now,
  }
  const before = await runDoctor(doctorOptions)

  const setupBase = {
    env,
    ...(dshHome ? { dshHome } : {}),
    ...(options.hubUrl ? { hubUrl: options.hubUrl } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.readOnlyTools ? { readOnlyTools: options.readOnlyTools } : {}),
  }

  const repairs = []
  const skipped = []
  const opencodeChecks = checksFor(before, ['opencode-adapter', 'opencode-gate', 'opencode-command'])
  if (opencodeChecks.some((check) => check.status !== 'ok')) {
    const repair = await previewRepair('opencode', runSetupOpenCode, {
      setupOptions: {
        ...setupBase,
        ...(options.opencodePaths ? { paths: options.opencodePaths } : {}),
      },
    })
    if (repair.skipped) skipped.push({ kind: 'opencode', reason: repair.reason })
    else if (repair.wouldChange !== false && repair.action !== 'unchanged') repairs.push(repair)
  }

  const siyuanChecks = checksFor(before, ['siyuan-adapter', 'siyuan-gate'])
  const siyuanNotVerified = siyuanChecks.some((check) => /未找到思源工作空间/.test(check.message || ''))
  if (!siyuanNotVerified && siyuanChecks.some((check) => check.status !== 'ok')) {
    const repair = await previewRepair('siyuan', runSetupSiyuan, {
      setupOptions: {
        ...setupBase,
        ...(options.siyuanPaths ? { paths: options.siyuanPaths } : {}),
      },
    })
    if (repair.skipped) skipped.push({ kind: 'siyuan', reason: repair.reason })
    else if (repair.wouldChange !== false && repair.action !== 'unchanged') repairs.push(repair)
  }

  let manifestPlan = planAdapterManifest(before, {
    env,
    opencodePaths: options.opencodePaths,
    siyuanPaths: options.siyuanPaths,
    now,
  })

  textOut.write('浑仪 doctor --apply（修复受管适配器并更新本地适配器清单）\n')
  textOut.write(`初始检查：正常 ${before.summary.ok} / 异常 ${before.summary.fail} / 盲区 ${before.summary.warn}\n`)

  if (repairs.length === 0 && !manifestPlan.changed) {
    for (const skip of skipped) textOut.write(`\n跳过 ${skip.kind} 自动修复：${skip.reason}\n`)
    textOut.write('没有可自动修复项；适配器清单已是最新。\n')
    return finish({ ok: before.ok, code: before.ok ? 0 : 1, changed: false, dryRun, report: before, repairs: [], skipped, manifest: manifestPlan })
  }

  for (const repair of repairs) {
    textOut.write(`\n--- 将修复：${repair.kind} 适配器 ---\n`)
    textOut.write(repair.preview.endsWith('\n') ? repair.preview : `${repair.preview}\n`)
  }
  for (const skip of skipped) {
    textOut.write(`\n跳过 ${skip.kind} 自动修复：${skip.reason}\n`)
  }
  textOut.write(`\n将更新本地适配器清单：${manifestPlan.file}（${manifestPlan.inventory.length} 个适配器）\n`)

  if (dryRun) {
    textOut.write('\n[dry-run] 未写入任何数据或配置。\n')
    return finish({ ok: true, code: 0, dryRun: true, changed: false, report: before, repairs, skipped, manifest: manifestPlan })
  }
  if (!yes) {
    const confirm = options.confirm || ((question) => confirmAction(question, {
      input: options.input || process.stdin,
      output: options.output || options.stdout || process.stdout,
    }))
    const accepted = await confirm('\n确认应用以上修复并更新适配器清单？[y/N] ')
    if (!accepted) {
      textOut.write('未确认，已取消；没有修改任何配置。\n')
      return finish({ ok: false, code: 1, cancelled: true, changed: false, report: before, repairs, skipped, manifest: manifestPlan })
    }
  }

  const applied = []
  const backups = []
  for (const repair of repairs) {
    const setupOptions = {
      ...setupBase,
      stdout: textOut,
      yes: true,
      dryRun: false,
      ...(repair.kind === 'opencode'
        ? (options.opencodePaths ? { paths: options.opencodePaths } : {})
        : (options.siyuanPaths ? { paths: options.siyuanPaths } : {})),
    }
    try {
      const result = await repair.run(setupOptions)
      applied.push({
        kind: repair.kind,
        action: result.action,
        changed: Boolean(result.changed),
        backups: result.backups || [],
        receipt: result.receipt || null,
      })
      backups.push(...(result.backups || []))
    } catch (error) {
      const failedReceipt = writeReceipt(
        before.dshHome,
        'doctor-apply-failed',
        {
          kind: 'doctor-apply',
          status: 'failed',
          failedKind: repair.kind,
          error: error?.message || String(error),
          applied,
          skipped,
          backups,
        },
        { now },
      )
      textOut.write(`\n修复 ${repair.kind} 失败：${error?.message || String(error)}\n已完成的修复与备份保留如下，请按备份回滚或重试：\n`)
      for (const backup of backups) textOut.write(`  备份：${backup}\n`)
      if (failedReceipt) textOut.write(`  失败回执：${failedReceipt}\n`)
      if (json) finish({
        ok: false,
        code: 1,
        changed: applied.some((item) => item.changed),
        report: await runDoctor(doctorOptions),
        repairs: applied,
        skipped,
        manifest: manifestPlan,
        backups,
        receipt: failedReceipt,
      })
      throw new AdapterError(`doctor apply 修复 ${repair.kind} 失败：${error?.message || String(error)}`)
    }
  }

  const after = await runDoctor(doctorOptions)
  manifestPlan = planAdapterManifest(after, {
    env,
    opencodePaths: options.opencodePaths,
    siyuanPaths: options.siyuanPaths,
    now,
  })
  let manifestBackup = null
  if (manifestPlan.changed || !existsSync(manifestPlan.file)) {
    manifestBackup = writeManifest(manifestPlan, { dshHome: after.dshHome, now })
    if (manifestBackup) backups.push(manifestBackup)
  }

  const receipt = writeReceipt(
    after.dshHome,
    'doctor-apply',
    {
      kind: 'doctor-apply',
      profile: after.profile,
      repairs: applied.map((item) => ({ kind: item.kind, action: item.action, receipt: item.receipt })),
      skipped,
      manifestFile: manifestPlan.file,
      manifestBackup,
      backups,
      before: before.summary,
      after: after.summary,
    },
    { now },
  )

  textOut.write(`\n适配器清单已更新：${manifestPlan.file}\n`)
  for (const backup of backups) textOut.write(`备份：${backup}\n`)
  if (receipt) textOut.write(`回执：${receipt}\n`)
  textOut.write(`\n${formatDoctorReport(after)}\n`)
  return finish({
    ok: after.ok,
    code: after.ok ? 0 : 1,
    changed: applied.some((item) => item.changed) || manifestPlan.changed,
    report: after,
    before,
    repairs: applied,
    skipped,
    manifest: manifestPlan,
    manifestBackup,
    backups,
    receipt,
  })
}

