import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  buildSchedulePlist,
  installSchedule,
  planSchedule,
  removeSchedule,
  statusSchedule,
} from '../dsh-hunyi/src/schedule.js'
import { sink } from './helpers/mock-hub.mjs'

function makeEnv() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-schedule-'))
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const env = { HOME: home, DSH_HOME: dshHome, PATH: '/usr/bin:/bin' }
  return { root, home, dshHome, env }
}

test('planSchedule 生成每周回顾 LaunchAgent 计划并转义 XML', () => {
  const { env, home, dshHome } = makeEnv()
  const plan = planSchedule({
    env,
    homeDir: home,
    dshHome,
    job: 'review',
    weekday: 0,
    hour: 20,
    minute: 30,
    days: 14,
    nodePath: '/opt/node&bin/node',
    binPath: '/repo/bin/<hunyi>',
  })
  assert.equal(plan.label, 'com.hunyi.review')
  assert.equal(plan.plistPath, path.join(home, 'Library', 'LaunchAgents', 'com.hunyi.review.plist'))
  assert.deepEqual(plan.calendar, { Weekday: 0, Hour: 20, Minute: 30 })
  assert.deepEqual(plan.programArguments.slice(-4), ['review', '--yes', '--days', '14'])
  assert.match(plan.content, /&lt;hunyi&gt;/)
  assert.match(plan.content, /\/opt\/node&amp;bin\/node/)
  assert.match(plan.content, /<key>Weekday<\/key>\n\s+<integer>0<\/integer>/)
  assert.match(plan.content, /<key>DSH_HOME<\/key>/)
  assert.match(plan.stdoutPath, /schedule\/logs\/review\.out\.log$/)

  const dashboard = planSchedule({ env, homeDir: home, dshHome, job: 'dashboard' })
  assert.equal(dashboard.label, 'com.hunyi.dashboard')
  assert.ok(dashboard.programArguments.includes('dashboard'))
  assert.throws(() => planSchedule({ env, homeDir: home, dshHome, job: 'nope' }), /未知定时任务/)
  assert.throws(() => planSchedule({ env, homeDir: home, dshHome, weekday: 7 }), /weekday/)
  assert.throws(() => planSchedule({ env, homeDir: home, dshHome, hour: 24 }), /hour/)
  assert.ok(buildSchedulePlist(plan).startsWith('<?xml version="1.0"'))
})

test('schedule install/status/remove 预览、确认、备份与 launchctl 调用', async () => {
  const { home, dshHome, env } = makeEnv()
  const calls = []
  const launchctlRunner = (args) => {
    calls.push(args)
    return { status: 0, stdout: 'ok', stderr: '' }
  }
  const out = sink()
  const dry = await installSchedule({
    env,
    dshHome,
    stdout: out,
    dryRun: true,
    platform: 'darwin',
    launchctlRunner,
  })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.changed, false)
  assert.match(out.text, /\[dry-run\]/)
  assert.equal(calls.length, 0)
  assert.equal(existsSync(dry.plan.plistPath), false)

  const declined = await installSchedule({
    env,
    dshHome,
    stdout: sink(),
    platform: 'darwin',
    confirm: async () => false,
    launchctlRunner,
  })
  assert.equal(declined.cancelled, true)
  assert.equal(existsSync(declined.plan.plistPath), false)

  const installed = await installSchedule({
    env,
    dshHome,
    stdout: sink(),
    platform: 'darwin',
    yes: true,
    job: 'review',
    weekday: 1,
    hour: 9,
    minute: 5,
    launchctlRunner,
    now: new Date('2026-12-31T00:00:00.000Z'),
  })
  assert.equal(installed.ok, true)
  assert.equal(installed.changed, true)
  assert.ok(existsSync(installed.plan.plistPath))
  assert.ok(installed.receipt && existsSync(installed.receipt))
  const plist = readFileSync(installed.plan.plistPath, 'utf8')
  assert.match(plist, /<string>review<\/string>\n\s+<string>--yes<\/string>\n\s+<string>--days<\/string>\n\s+<string>7<\/string>/)
  assert.match(plist, /<key>Hour<\/key>\n\s+<integer>9<\/integer>/)
  assert.ok(calls.some((args) => args[0] === 'bootout'))
  assert.ok(calls.some((args) => args[0] === 'bootstrap' && args[2] === installed.plan.plistPath))

  const status = await statusSchedule({ env, dshHome, stdout: sink(), platform: 'darwin', launchctlRunner })
  assert.equal(status.exists, true)
  assert.equal(status.loaded, true)

  const rein = await installSchedule({
    env,
    dshHome,
    stdout: sink(),
    platform: 'darwin',
    yes: true,
    launchctlRunner,
    now: new Date('2026-12-31T00:10:00.000Z'),
  })
  assert.ok(rein.backup && existsSync(rein.backup))

  const removed = await removeSchedule({
    env,
    dshHome,
    stdout: sink(),
    platform: 'darwin',
    yes: true,
    launchctlRunner,
    now: new Date('2026-12-31T00:20:00.000Z'),
  })
  assert.equal(removed.changed, true)
  assert.equal(existsSync(installed.plan.plistPath), false)
  assert.ok(removed.backup && existsSync(removed.backup))

  const removedAgain = await removeSchedule({ env, dshHome, stdout: sink(), platform: 'darwin', yes: true, launchctlRunner })
  assert.equal(removedAgain.changed, false)

  await assert.rejects(
    () => installSchedule({ env, dshHome, stdout: sink(), platform: 'linux' }),
    /只支持 macOS/,
  )
})

test('schedule install 在 launchctl bootstrap 失败时给出明确错误', async () => {
  const { dshHome, env } = makeEnv()
  await assert.rejects(
    () => installSchedule({
      env,
      dshHome,
      stdout: sink(),
      platform: 'darwin',
      yes: true,
      launchctlRunner: (args) => (args[0] === 'bootstrap'
        ? { status: 1, stderr: 'Load failed' }
        : { status: 0, stdout: '' }),
    }),
    /launchctl bootstrap 失败/,
  )
})

test('schedule 首次安装 bootstrap 失败清理新 plist 并写失败回执', async () => {
  const { dshHome, env } = makeEnv()
  const now = new Date('2026-12-31T00:00:00.000Z')
  let plistPath = null
  await assert.rejects(
    () => installSchedule({
      env,
      dshHome,
      stdout: sink(),
      platform: 'darwin',
      yes: true,
      now,
      launchctlRunner: (args) => {
        if (args[0] === 'bootstrap') return { status: 1, stderr: 'Load failed' }
        return { status: 0, stdout: '' }
      },
    }).catch((error) => {
      const match = /LaunchAgent 写入 (.+) 后/.exec(error.message)
      if (match) plistPath = match[1]
      throw error
    }),
    /已清理新写入的 plist.*失败回执/,
  )
  assert.ok(plistPath)
  assert.equal(existsSync(plistPath), false)
  const receiptsDir = path.join(dshHome, 'hunyi', 'state', 'receipts')
  assert.ok(readdirSync(receiptsDir).some((name) => name.startsWith('schedule-install-failed-')))
})

test('schedule 重装 bootstrap 失败恢复旧 plist 并校验重新加载结果', async () => {
  const { dshHome, env } = makeEnv()
  const now = new Date('2026-12-31T00:00:00.000Z')
  await installSchedule({
    env,
    dshHome,
    stdout: sink(),
    platform: 'darwin',
    yes: true,
    launchctlRunner: () => ({ status: 0, stdout: '' }),
  })
  const plan = planSchedule({ env, dshHome, platform: 'darwin' })
  const original = readFileSync(plan.plistPath, 'utf8')
  let bootstrapCalls = 0
  await assert.rejects(
    () => installSchedule({
      env,
      dshHome,
      stdout: sink(),
      platform: 'darwin',
      yes: true,
      weekday: 2,
      now: new Date('2026-12-31T01:00:00.000Z'),
      launchctlRunner: (args) => {
        if (args[0] === 'bootstrap') {
          bootstrapCalls += 1
          return bootstrapCalls === 1 ? { status: 1, stderr: 'Load failed' } : { status: 0, stdout: '' }
        }
        return { status: 0, stdout: '' }
      },
    }),
    /已恢复旧 plist 并重新加载/,
  )
  assert.equal(readFileSync(plan.plistPath, 'utf8'), original)
  assert.equal(bootstrapCalls, 2)
})

test('schedule remove 在 bootout 失败时中止并保留 plist', async () => {
  const { dshHome, env } = makeEnv()
  await installSchedule({
    env,
    dshHome,
    stdout: sink(),
    platform: 'darwin',
    yes: true,
    launchctlRunner: () => ({ status: 0, stdout: '' }),
  })
  const plan = planSchedule({ env, dshHome, platform: 'darwin' })
  await assert.rejects(
    () => removeSchedule({
      env,
      dshHome,
      stdout: sink(),
      platform: 'darwin',
      yes: true,
      launchctlRunner: (args) => (args[0] === 'bootout' ? { status: 1, stderr: 'Bootout failed' } : { status: 0, stdout: '' }),
    }),
    /launchctl bootout 失败.*失败回执/,
  )
  assert.equal(existsSync(plan.plistPath), true)
  const receiptsDir = path.join(dshHome, 'hunyi', 'state', 'receipts')
  assert.ok(readdirSync(receiptsDir).some((name) => name.startsWith('schedule-remove-failed-')))
})
